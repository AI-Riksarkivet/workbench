"""A dataset's descriptor as a person sets it: ``PUT /descriptors/{dataset}`` with their answers, ``DELETE`` to clear.

Only someone who may write every table the descriptor names may set it (owner, 2026-11-30, #27). The door reads the
dataset as the caller, makes its suggestion again from the tables they opened (`workbench.media.suggestions`), builds the
descriptor from their answers (`workbench.lancekit.declaring`), judges it against those tables, asks who may write each
table it names, and keeps it with the identity each table has now (`workbench.descriptors`). Every service then reads it
for every reader of the dataset, each through their own opens (`workbench.lancekit.registry`).

Who may write:

- a lakehouse read as the person: the lakehouse, asked as them at its own door about every table at once
  (``POST /management/v1/access/my-permissions``, `docs/sjobod/catalog-openapi.json`), ``can_write_data``;
- any source the workbench decides for (a lance-namespace catalog, a bare table, a lakehouse read as the workbench),
  whose data the workbench only reads: an administrator of an organisation its declared readers name
  (:func:`workbench_lets_describe`); with authorization off, which the settings allow only with sign-in off, everyone;
- a lakehouse's directory stand-in, read as nobody, which runs only with sign-in off: everyone.

Over a dataset its pipeline stamped, a person's description overrides the stamp (ADR 0048), by the same rule of who may:
it starts from the stamp's roles, keeps what no choice covers, and clearing it brings the stamp back; the stamp stays on its
tables, and nothing is written to a source. A dataset git's file declares is answered 409: that is used, and a person's
would never be.
"""

from __future__ import annotations

import json
from collections.abc import Set as AbstractSet
from datetime import datetime
from enum import StrEnum
from typing import Annotated, Final

import httpx
from fastapi import APIRouter, Path
from pydantic import BaseModel, Field, ValidationError, field_validator
from starlette.concurrency import run_in_threadpool

from annotator.api.dependencies import StoreDep
from annotator.api.security import AuthorizerDep, CallerDep, CurrentSubject
from annotator.audit_actions import AnnotatorAuditAction
from annotator.people import RECORDS_PERSON
from annotator.state.store import AnnotatorStore
from workbench.deadline import request_within
from workbench.descriptors import PersonDescriptor
from workbench.exceptions import ConflictError, ForbiddenError, NotFoundError, ServiceUnavailableError
from workbench.governed.audit import AuditOutcome, audit
from workbench.governed.fga import Authorizer
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.catalog import CALL_TIMEOUT_S
from workbench.lancekit.declaring import AnswerRefused, answers_in, declare, refuse_unfit
from workbench.lancekit.descriptor import Declared, DeclaredBy
from workbench.lancekit.graph_contract import read_in
from workbench.lancekit.registry import DatasetHandle, unknown_to
from workbench.lancekit.suggestion import Answers
from workbench.media.deps import StateDep
from workbench.media.state import AppState, dataset_handle
from workbench.media.suggestions import descriptor_suggestion, standing
from workbench.sources import NamespaceSource, SjobodSource, SourceIdentity, TablesSource, lists_alike, workbench_decides


router = APIRouter(prefix="/descriptors", tags=["descriptors"], dependencies=RECORDS_PERSON)

#: The most a person's answers may hold, serialized: a few dozen choices, each a column or a short list.
MAX_ANSWERS_BYTES: Final = 64 * 1024
#: What the lakehouse names the permission to write a table's data (`docs/sjobod/catalog-openapi.json`, MyPermissionsResponse).
CAN_WRITE_DATA: Final = "can_write_data"
#: How many tables one question asks about: each is two of the pairs the lakehouse takes at once (the action, and whether
#: the caller sees the table), 1,000 items at most (`docs/sjobod/catalog-openapi.json`, MyPermissionsBatchRequest).
MOST_ASKED: Final = 200

#: What a caller who may write every table they see is told of a record that names one they could not open: the rule, and
#: not that there is such a table.
WHO_MAY_CHANGE: Final = "only someone who may read and write every table the description names may change it"

DatasetPath = Annotated[str, Path(min_length=1, max_length=512)]


class DescriptorAnswers(BaseModel):
    """A person's answers to the dataset's suggested descriptor, each keyed by its choice's path
    (`workbench.lancekit.declaring.CHOICES`)."""

    answers: Answers

    @field_validator("answers")
    @classmethod
    def _bounded(cls, answers: Answers) -> Answers:
        size = len(json.dumps(answers, default=str, separators=(",", ":")).encode())
        if size > MAX_ANSWERS_BYTES:
            raise ValueError(f"answers hold at most {MAX_ANSWERS_BYTES} bytes; these hold {size}")
        return answers


class _Verdict(BaseModel):
    """What the lakehouse lets the caller do with one table it was asked about (ObjectPermissions)."""

    id: str
    permissions: dict[str, bool]


class _Verdicts(BaseModel):
    """The lakehouse's answer, one verdict per table asked about, in the order asked (MyPermissionsBatchResponse)."""

    results: list[_Verdict]


def _lakehouse_refuses(source: SjobodSource, caller: LakehouseCaller, tables: dict[str, list[str]]) -> list[str]:
    """The tables of ``tables`` (each by its catalog id) the lakehouse does not let ``caller`` write, asked as them, on
    their own token, in one question at the lakehouse's own door (``POST /management/v1/access/my-permissions``,
    `docs/sjobod/catalog-openapi.json`), which answers for the caller alone, in the order asked, and ``false`` alike for a
    table they may not see and a name that holds none. Any other answer, or none in time, says nothing, and the save is
    refused 503 rather than decided on a check that did not run."""
    if source.uri is None or caller.token is None:
        raise ServiceUnavailableError("the lakehouse cannot be asked who may write its tables")
    names = list(tables)
    refused: list[str] = []
    with httpx.Client(follow_redirects=False) as http:
        for start in range(0, len(names), MOST_ASKED):
            asked = names[start : start + MOST_ASKED]
            items = [{"kind": "table", "id": source.delimiter.join(tables[name]), "relations": [CAN_WRITE_DATA]} for name in asked]
            try:
                answer = request_within(
                    http,
                    "POST",
                    f"{source.uri.rstrip('/')}/management/v1/access/my-permissions",
                    seconds=CALL_TIMEOUT_S,
                    params={"delimiter": source.delimiter},
                    json={"items": items},
                    headers={"Authorization": f"Bearer {caller.token()}"},
                )
            except httpx.HTTPError as exc:
                raise ServiceUnavailableError("the lakehouse did not answer who may write its tables") from exc
            if answer.status_code != 200:
                raise ServiceUnavailableError(f"the lakehouse answered {answer.status_code} when asked who may write its tables")
            try:
                verdicts = _Verdicts.model_validate_json(answer.content).results
            except ValidationError as exc:
                raise ServiceUnavailableError("the lakehouse's answer on who may write its tables is not one it documents") from exc
            if [verdict.id for verdict in verdicts] != [item["id"] for item in items]:
                raise ServiceUnavailableError("the lakehouse did not answer about every table it was asked about")
            refused += [name for name, verdict in zip(asked, verdicts, strict=True) if verdict.permissions.get(CAN_WRITE_DATA) is not True]
    return refused


async def workbench_lets_describe(authz: Authorizer, source: SjobodSource | NamespaceSource | TablesSource, subject: str) -> bool:
    """Who may describe a dataset of a source the workbench decides for (owner, 2026-11-30): an administrator of an
    organisation its declared readers name (``can_administer`` on ``org:<id>`` for an id in ``readers.orgs``). Where two
    organisations read one source, an admin of either sets the description both read."""
    for org in source.readers.orgs:
        if await authz.check(user=subject, relation="can_administer", obj=f"org:{org}"):
            return True
    return False


class Writable(BaseModel):
    """Which of some tables a caller may write, by their source's rule, and the words a refused save would answer."""

    tables: dict[str, bool]
    #: What a save naming a table not writable here answers, given the tables it names that are not.
    refusal_for: str = ""

    def refusal(self, named: list[str]) -> str | None:
        """Why a save naming ``named`` is refused, or None when every one of them is writable."""
        refused = [table for table in named if not self.tables.get(table, False)]
        return None if not refused else self.refusal_for.replace("{tables}", ", ".join(refused))


async def writable(
    authz: Authorizer | None, source: SjobodSource | NamespaceSource | TablesSource, tables: dict[str, list[str]], caller: LakehouseCaller, subject: str
) -> Writable:
    """Which of ``tables`` (each by its catalog id) the caller may write, by its source's rule (the module's docstring)."""
    if isinstance(source, SjobodSource) and source.identity is SourceIdentity.PERSON:
        refused = set(await run_in_threadpool(_lakehouse_refuses, source, caller, tables))
        return Writable(
            tables={table: table not in refused for table in tables},
            refusal_for="only someone who may write every table the description names may change it, and you may not write {tables}",
        )
    if not workbench_decides(source) or authz is None:
        # No store to ask: a lakehouse's directory stand-in, read as nobody, and any source with authorization off. The
        # settings refuse both unless sign-in is off too (`workbench.media.config.GovernedMediaSettings`), when every
        # request is the one local person.
        return Writable(tables=dict.fromkeys(tables, True))
    may = await workbench_lets_describe(authz, source, subject)
    return Writable(
        tables=dict.fromkeys(tables, may), refusal_for=f"only an administrator of an organisation that reads source {source.name!r} may describe its datasets"
    )


async def require_write(
    authz: Authorizer | None, source: SjobodSource | NamespaceSource | TablesSource, tables: dict[str, list[str]], caller: LakehouseCaller, subject: str
) -> None:
    """Refuse (403) a caller who may not write every one of ``tables``, naming only those of them they may not."""
    if (refusal := (await writable(authz, source, tables, caller, subject)).refusal(list(tables))) is not None:
        raise ForbiddenError(refusal)


def _given_by(handle: DatasetHandle) -> str | None:
    """Why a person's descriptor would never be used here: git's file describes the dataset."""
    if handle.descriptor.declared_by is DeclaredBy.FILE:
        return f"the deployment describes dataset {handle.id!r} in a file of its own, which stands over any description a person sets"
    return None


async def _readable(state: AppState, dataset: str, caller: LakehouseCaller) -> DatasetHandle:
    handle = await run_in_threadpool(dataset_handle, state, dataset, caller)
    if (given := _given_by(handle)) is not None:
        raise ConflictError(given)
    return handle


def _not_yours(handle: DatasetHandle) -> NotFoundError:
    return NotFoundError(f"no description a person set applies to dataset {handle.id!r}")


def _base(handle: DatasetHandle, stands: Declared | None) -> Declared | None:
    """What a save keeps of what no answer covers: the pipeline's stamp's, else what ``stands``, but for the parts read from a
    table the caller did not open and that is not known to be gone, which they could not be let write."""
    base = stands if handle.descriptor.whole_stamp is None else handle.descriptor.whole_stamp
    if base is None:
        return None
    unopened = base.tables_named() - handle.descriptor.tables.keys()
    return base.without(unopened - _gone(handle, unopened))


class Hold(StrEnum):
    """How a dataset's record stands to one caller (:func:`_current`)."""

    NONE = "none"
    #: It applies to this caller: their read opened every table it names, but for any it can do without that no longer
    #: exists, whose roles are left out.
    LIVE = "live"
    #: It applies to them in part: a table it can do without is one they did not open, and the workbench cannot say it is
    #: gone.
    PART = "part"
    #: A table it needs no longer exists, as the workbench itself can establish (:func:`_gone`), and this caller opened
    #: every other one: it applies to nobody.
    DEAD = "dead"
    #: A table it needs is one this caller did not open, and the workbench cannot say it is gone: refused or hidden from
    #: them, it is not theirs to see.
    HIDDEN = "hidden"


def _gone(handle: DatasetHandle, tables: set[str]) -> set[str]:
    """Of ``tables``, those the workbench itself can establish no longer exist: the ones the listing of a source that
    lists to every caller alike (`workbench.sources.lists_alike`) leaves out. On a lakehouse read as the person it can
    establish nothing, and no record is dead. Nor where the listing was cut at the workbench's bound: what it leaves out
    may be past the cut."""
    if not lists_alike(handle.source) or handle.descriptor.listing_truncated:
        return set()
    listed = handle.descriptor.tables.keys() | handle.descriptor.unreadable.keys()
    return {table for table in tables if table not in listed}


async def _current(store: AnnotatorStore, handle: DatasetHandle) -> tuple[PersonDescriptor | None, Hold, set[str]]:
    """The dataset's record, how it stands to this caller, and the tables it names that their read did not open."""
    record = await store.descriptor(handle.id)
    if record is None:
        return None, Hold.NONE, set()
    declared = read_in(record.declared, handle.descriptor.tables)
    missing = declared.tables_named() - handle.descriptor.tables.keys()
    can_do_without = missing.isdisjoint(declared.tables_required())
    if _gone(handle, missing) == missing:
        hold = Hold.LIVE if can_do_without else Hold.DEAD
    else:
        hold = Hold.PART if can_do_without else Hold.HIDDEN
    return record.model_copy(update={"declared": declared}), hold, missing


def write_scope(
    handle: DatasetHandle, current: PersonDescriptor | None, declared: Declared | None, unopened: AbstractSet[str] = frozenset()
) -> dict[str, list[str]]:
    """The owner's rule for a save (2026-11-30): the tables it must be let write, each by its catalog id, are those the
    descriptor it builds names (``declared``; none for a clear), and those the record it replaces names that still exist.
    Those of the record's the caller did not open (``unopened``) are left to who asks: gone, there is nothing to write; not
    known to be gone, the caller is refused without a word of them."""
    tables = set() if declared is None else declared.tables_named()
    if current is not None:
        tables |= current.declared.tables_named() - unopened
    return {table: handle.table_id(table) for table in sorted(tables)}


class RecordView(BaseModel):
    """A person's record as a reader it applies to may see it."""

    #: Who set it, by the name the annotator keeps for them (`annotator.people`), or their principal when it keeps none.
    set_by: str
    set_at: datetime
    #: The record's revision, which the reads of the dataset name after a save (`?descriptor_revision=`).
    revision: int
    answers: Answers
    #: A table it needs no longer exists: it applies to nobody until it is cleared or described again.
    dead: bool = False


class Cleared(BaseModel):
    """A clear's own revision, which the reads of the dataset name after it (`?descriptor_revision=`)."""

    revision: int


class DescriptorStanding(BaseModel):
    """What the form shows before a person fills it in: the record that applies to them, and whether they may save."""

    #: The record a person set, when one applies to the caller; ``None`` when none does (as a DELETE answers 404).
    record: RecordView | None
    #: Whether a save by the caller might be accepted: with a record, they may write every table it names (a save must
    #: cover them); with none, they may write at least one table they opened. A save is then judged on the tables its
    #: descriptor names (:func:`write_scope`), which the form keeps to the ones ``writable`` marks.
    may_set: bool
    #: Why not, in the words a refused save would answer.
    refusal: str | None = None
    #: Whether the caller may clear the record: its setter always, else who may write every table it names that exists.
    may_clear: bool = False
    #: Each table the caller opened, or the description names and is gone, and whether they may write it: a candidate naming one they may not is unavailable.
    writable: dict[str, bool] = Field(default_factory=dict)


async def _view(store: AnnotatorStore, record: PersonDescriptor, *, hidden: AbstractSet[str] = frozenset(), dead: bool = False) -> RecordView:
    answers = answers_in(record.answers, record.declared, hidden)
    names = await store.names_of([record.set_by])
    return RecordView(set_by=names.get(record.set_by, record.set_by), set_at=record.set_at, revision=record.revision, answers=answers, dead=dead)


@router.get("/{dataset}")
async def descriptor_standing(
    dataset: DatasetPath, caller: CallerDep, state: StateDep, store: StoreDep, subject: CurrentSubject, authz: AuthorizerDep
) -> DescriptorStanding:
    """The record a person set on ``dataset`` as the caller may see it, and whether they may save or clear one: 403 or 404
    as a read of the dataset answers it. To a caller a record does not apply to, and who did not set it, the answer is
    the one a dataset with no record gives; one it applies to in part is told of no table they do not know of
    (`workbench.lancekit.registry.unknown_to`), and may not change it."""
    handle = await run_in_threadpool(dataset_handle, state, dataset, caller)
    if (given := _given_by(handle)) is not None:
        return DescriptorStanding(record=None, may_set=False, refusal=given)
    record, hold, unopened = await _current(store, handle)
    mine = record is not None and record.set_by == subject
    opened = sorted(handle.descriptor.tables)
    stands = standing(handle)
    # A part that stands on a table that is gone is kept by whoever may write the others.
    gone = _gone(handle, set() if stands is None else stands.tables_named() - handle.descriptor.tables.keys())
    may = await writable(authz, handle.source, {table: handle.table_id(table) for table in [*opened, *sorted(gone)]}, caller, subject)
    if record is None or (hold is Hold.HIDDEN and not mine):
        refusal = None if any(may.tables.values()) else may.refusal(opened)
        return DescriptorStanding(record=None, may_set=refusal is None, refusal=refusal, writable=may.tables)
    if mine and hold in (Hold.HIDDEN, Hold.PART):
        why = "it names a table you cannot open now: you may clear it, and change it only once you can read every table it names"
        return DescriptorStanding(record=await _view(store, record), may_set=False, refusal=why, may_clear=True, writable=may.tables)
    refusal = may.refusal(sorted(write_scope(handle, record, None, unopened)))
    if hold is Hold.PART:
        hidden = unknown_to(record.declared.tables_named(), handle.source, handle.descriptor.known_tables)
        return DescriptorStanding(record=await _view(store, record, hidden=hidden), may_set=False, refusal=refusal or WHO_MAY_CHANGE, writable=may.tables)
    # That it is dead is told only to who may clear it; to anyone else nothing changes.
    view = await _view(store, record, dead=hold is Hold.DEAD and (mine or refusal is None))
    return DescriptorStanding(record=view, may_set=refusal is None, refusal=refusal, may_clear=mine or refusal is None, writable=may.tables)


@router.put("/{dataset}")
async def set_descriptor(
    dataset: DatasetPath,
    payload: DescriptorAnswers,
    caller: CallerDep,
    state: StateDep,
    store: StoreDep,
    subject: CurrentSubject,
    authz: AuthorizerDep,
) -> RecordView:
    """Set ``dataset``'s descriptor from the caller's answers: 403 or 404 as a read of the dataset answers it, 409 for one
    the deployment's file describes; 422 for an answer the suggestion does not take (naming its choice) or a descriptor the
    tables do not hold; 403 when they may not write a table the new one names, judged first as if no record stood; then
    409 when a record they may not see stands in the way, or the record changed while they set it (one answer for
    both); and 403 when they may not write a table the record it replaces names and that still exists
    (:func:`write_scope`). The answer's
    revision is what the dataset's reads name after it."""
    # By the tables as they stand: the caller answers what their page shows of them, which the handle held here may not.
    handle = await run_in_threadpool((await _readable(state, dataset, caller)).as_it_stands)
    # Judged first exactly as if no record stood (422, then 403 on the new descriptor's own tables), so the answer to a
    # caller who may not save says nothing of a record they may not see; only then does the record in the way count.
    suggestion = await run_in_threadpool(descriptor_suggestion, handle)
    stands = standing(handle)
    declared = declare(suggestion, payload.answers, _base(handle, stands), stands, stamped=handle.descriptor.whole_stamp is not None)
    documents, doc_key = handle.descriptor.tables.get(declared.document.table) if declared.document is not None else None, declared.identity.doc_key
    if documents is not None and documents.column(doc_key) is None:
        why = f"{documents.name} has no {doc_key}"
        raise AnswerRefused("search.doc_key", f"name the column that says which document an item is of, or leave the documents out: {why}")
    refuse_unfit(declared, handle.descriptor.tables, handle.descriptor.unreadable, stands)
    await require_write(authz, handle.source, write_scope(handle, None, declared), caller, subject)
    current, hold, unopened = await _current(store, handle)
    if hold in (Hold.HIDDEN, Hold.PART):
        raise _changed(handle)
    await require_write(authz, handle.source, write_scope(handle, current, declared, unopened), caller, subject)
    tables = sorted(declared.tables_named())
    # A table that is gone keeps the identity it had, so another made under its name is not taken for it.
    gone = {name: None if current is None else current.tables.get(name) for name in tables if name not in handle.descriptor.tables}
    identities = gone | await run_in_threadpool(handle.table_identities, [name for name in tables if name not in gone])
    record = PersonDescriptor.model_construct(
        dataset=handle.id,
        source=handle.source.name,
        answers=payload.answers,
        declared=declared,
        tables=identities,
        stamp=handle.descriptor.stamp_digest,
        set_by=subject,
    )
    # Kept only if the record is still the one the checks above judged: a save racing another is refused, never applied
    # on a stale read.
    kept = await store.set_descriptor(record, expected=None if current is None else current.revision)
    if kept is None:
        raise _changed(handle)
    state.registry.forget(handle.id)
    audit(AnnotatorAuditAction.DESCRIPTOR_SET, AuditOutcome.SUCCESS, subject=subject, resource=f"dataset:{handle.id}", tables=tables)
    return await _view(store, kept)


def _changed(handle: DatasetHandle) -> ConflictError:
    """The one answer to a save another description stands in the way of: one that has just changed (a lost race), or
    one the caller may not see. Both read alike, so neither tells the caller which."""
    return ConflictError(
        f"the description of dataset {handle.id!r} could not be saved: another description of it stands or has just changed. "
        "Read it again; if none shows, ask whoever manages the dataset"
    )


@router.delete("/{dataset}")
async def clear_descriptor(dataset: DatasetPath, caller: CallerDep, state: StateDep, store: StoreDep, subject: CurrentSubject, authz: AuthorizerDep) -> Cleared:
    """Clear the descriptor a person set on ``dataset``, after which its pipeline's stamp applies again, or it is a plain
    table: its setter may, whatever
    its tables' state; anyone else when it applies to them, or is dead, and they may write every table it names that
    still exists (403 otherwise); 404 when none applies to the caller's read of it, and 409 when it changed meanwhile.
    The answer's revision is what the dataset's reads name after it."""
    handle = await _readable(state, dataset, caller)
    record, hold, unopened = await _current(store, handle)
    if record is None or (hold is Hold.HIDDEN and record.set_by != subject):
        raise _not_yours(handle)
    if record.set_by != subject:
        await require_write(authz, handle.source, write_scope(handle, record, None, unopened), caller, subject)
        if hold is Hold.PART:
            raise ForbiddenError(WHO_MAY_CHANGE)
    revision = await store.clear_descriptor(handle.id, expected=record.revision)
    if revision is None:
        raise ConflictError(f"the description of dataset {handle.id!r} changed while you cleared it: read it again")
    state.registry.forget(handle.id)
    audit(AnnotatorAuditAction.DESCRIPTOR_CLEAR, AuditOutcome.SUCCESS, subject=subject, resource=f"dataset:{handle.id}")
    return Cleared(revision=revision)
