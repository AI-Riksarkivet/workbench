"""Project lifecycle endpoints — open, send, freeze, publish, archive (§5.1).

The sibling of `tasks.py`, and it reads the permission the same way: from `PROJECT_EDGES`, never from
a ladder written here. Adding an edge to the machine gates it with no route change, and a route
cannot drift from the model.

**Publish crosses into the lakehouse, and each side decides its own half.** The annotator checks
`can_publish` on `project:<project_id>` in the workbench's own store; the publish then writes as the
workbench's own identity, and the lakehouse decides whether that identity may create the table in the
target namespace (and, under the run rule the namespace may declare, whether the run names its inputs). The
target is the deployment's: the project organisation's namespace of the warehouse the workbench writes its publishes
to (`AnnotatorSettings.publish_target`), never a person's choice. The person needs no lakehouse write grant, and the
commit names them as the run's originator.

The third precondition — every task terminal — is NOT checked here. It lives in the state store's `publish`
transition (`annotator.state.store`), on the task rows its transaction holds, so it holds for any caller.
"""

from __future__ import annotations

import logging
from enum import StrEnum
from typing import Annotated, Any, Final, Self

from fastapi import APIRouter, Depends, Path, Query, Request, status
from pydantic import AwareDatetime, BaseModel, Field, model_validator
from starlette.concurrency import run_in_threadpool

from annotator.annotations.access import work_unit
from annotator.api.dependencies import EndpointDep, PublishRunnerDep, StoreDep
from annotator.api.security import (
    READS_DATASET,
    AuthorizerDep,
    CallerDep,
    Checker,
    CheckerDep,
    CurrentSubject,
    lacking,
    require_view,
    unseen_project,
    unseen_task,
)
from annotator.api.v1.endpoints.tasks import TaskId, caller_facts, work_readable
from annotator.api.v1.responses import DropReceipt, JudgeState, SamplingState, SendReceipt, SimilarTo, TaskListing
from annotator.audit_actions import AnnotatorAuditAction
from annotator.core.config import get_annotator_settings
from annotator.corpus import InputTable, ItemsOf, input_tables, item_dataset, not_annotatable, unheld_versions
from annotator.item_time import TIMED_KINDS, UndeclaredTimeBase, doc_of, held_to, read_time_bases
from annotator.judgement import NO_JUDGE
from annotator.model_endpoint.client import NO_ENDPOINT, ModelEndpoint
from annotator.people import RECORDS_PERSON
from annotator.projects.machines import (
    PROJECT_EDGES,
    PROJECT_SEND_STATES,
    PROJECT_STATE_WORDS,
    CallerFacts,
    caller_events,
    project_transition,
)
from annotator.projects.masks import check_mask_fields
from annotator.projects.models import AnnotationProject, Chosen, ItemSource, MediaRef, SamplingStrategy, SentSource, Shape, ShapeType, Task, TaskState, sent_id
from annotator.projects.ontology import ShapeLike, membership_violation
from annotator.sampling import SAMPLING_OFF, SCORED, NoSuchProposal, why_unavailable
from annotator.similar import neighbours
from annotator.state.store import AnnotatorStore
from annotator.state.task_query import (
    MAX_FILTER,
    MAX_NAMED_TASKS,
    MAX_OFFSET,
    DateField,
    ItemWork,
    JudgeCounts,
    Near,
    PageExtras,
    SamplingCounts,
    SortOrder,
    TaskFilter,
    TaskPage,
    TaskSort,
    principals_in,
)
from annotator.text import MAX_MASK, MAX_TEXT, Id, Text
from workbench.exceptions import ConflictError, ForbiddenError, NotFoundError, ServiceUnavailableError
from workbench.governed.audit import AuditOutcome, audit
from workbench.governed.fga import Grant
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.nearest import NothingToCompare
from workbench.media.deps import StateDep
from workbench.media.source_gate import require_read
from workbench.media.state import AppState
from workbench.media_time import TimeBase, Unit


logger = logging.getLogger(__name__)


router = APIRouter(prefix="/projects", tags=["annotation-projects"], dependencies=RECORDS_PERSON)

ProjectId = Annotated[str, Path(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")]

#: Project edges caused by the SYSTEM (the publish saga), never by a principal. Refused on the HTTP
#: surface: `PROJECT_EDGES` giving them no permission means "no principal fires this",
#: and exposing them would let anyone mark another operator's publish succeeded.
SYSTEM_ONLY_EVENTS: Final[frozenset[str]] = frozenset(e for (_s, e), (_t, p) in PROJECT_EDGES.items() if p is None)

#: The most tasks one send creates, replicas included.
SEND_CAP: Final[int] = 1000


class ProjectEventRequest(BaseModel):
    """One event against a project. `event` must be an edge in `PROJECT_EDGES`.

    Carries no tenant: the authorization object is `project:<project_id>` from the path,
    so a caller cannot name the object its own permission is checked against.
    """

    event: Annotated[Text, Field(min_length=1, max_length=64)]


class PredictionShape(BaseModel):
    """One pre-annotation as a SENDER may state it — `Shape` minus its provenance.

    Declared separately rather than reusing `Shape` for the same reason `SendItem` is not a `Task`:
    `Shape` carries `source`, and `source` is how every later surface tells suggested work from
    drawn work. A sender able to set it could stamp `human` on five hundred items nobody looked at,
    and they would read as annotated for the rest of the corpus's life. Omitting the field is
    stronger than overwriting it — there is no path by which it can arrive.

    Unknown keys are IGNORED (pydantic's default), so a client sending a whole `Shape` is not an
    error; the fields it may not write simply do not land.
    """

    #: The stored shape's own type, so a prediction the door takes is always a `Shape` the send can build.
    shape_type: ShapeType
    label: Annotated[Text, Field(max_length=128)] | None = None
    x: float | None = None
    y: float | None = None
    width: float | None = None
    height: float | None = None
    rotation: float | None = None
    polygon: list[float] = Field(default_factory=list)
    #: Its time on a recording or a film: its first and last unit (a frame, a sample), both or neither, in the item's
    #: time base, which its dataset declares (`annotator.item_time`). A base the sender states is held to the item's.
    time_start: Unit | None = None
    time_end: Unit | None = None
    time_base: TimeBase | None = None
    parent_id: Id | None = None
    char_start: int | None = None
    char_end: int | None = None
    #: A brush mask's run lengths and the height and width of the picture they cover (`annotator.projects.masks`).
    mask: Annotated[Text, Field(max_length=MAX_MASK)] | None = None
    mask_height: int | None = None
    mask_width: int | None = None
    text: Annotated[Text, Field(max_length=MAX_TEXT)] | None = None
    attributes: dict[Annotated[Text, Field(max_length=64)], Annotated[Text, Field(max_length=4096)]] = Field(default_factory=dict, max_length=64)
    group: Annotated[Text, Field(max_length=128)] | None = None
    #: A producer's OWN confidence. Unlike `source` this is the sender's to state — it describes the
    #: suggestion, not who made it — and the uncertainty selector (`open_browse.md` §4) reads it.
    confidence: float | None = Field(default=None, ge=0.0, le=1.0)
    model_version: Annotated[Text, Field(max_length=128)] | None = None

    @model_validator(mode="after")
    def _a_time_is_whole(self) -> Self:
        if (self.time_start is None) != (self.time_end is None):
            raise ValueError("a prediction's time is time_start and time_end, both or neither")
        if self.time_base is not None and self.time_start is None:
            raise ValueError("a prediction with no time states no time base")
        if self.time_start is not None and self.time_end is not None and self.time_end < self.time_start:
            raise ValueError(f"time_end {self.time_end} is before time_start {self.time_start}")
        check_mask_fields(self.mask, self.mask_height, self.mask_width)
        return self


class SendItem(BaseModel):
    """One item to send. Deliberately NOT a `Task`.

    Accepting a full `Task` would let the sender supply `state`, `submitted_by`, `reviewed_by` and
    `review_action` — fabricating reviewed work with forged provenance, and defeating the entire
    "attribution comes from the task, not the payload" guarantee, because the client would have
    written the task. Only the fields that describe WHAT to annotate are accepted; everything about
    who did what is server-written — including a prediction's `source`, which is why the shapes
    below are `PredictionShape` and not `Shape`.
    """

    task_id: Annotated[Text, Field(max_length=64, pattern=r"^[A-Za-z0-9_-]+$")] | None = None
    source: SentSource
    media: MediaRef
    #: PRE-ANNOTATIONS for this item — the bulk-labeling payload. Empty for an ordinary send. Capped
    #: because a prediction rides the task document: an unbounded list is an unbounded row.
    prediction: list[PredictionShape] = Field(default_factory=list, max_length=200)


class SendItemsRequest(BaseModel):
    """Send items into a project as tasks (§5.1: legal in draft/labeling, state unchanged)."""

    items: list[SendItem] = Field(min_length=1, max_length=SEND_CAP)
    #: The proposal this send follows (`POST /projects/{id}/sampling/proposals`), or none: each item the proposal chose
    #: is recorded as sampling's choice, and every other as the sender's.
    proposal: Id | None = None


async def _check(checker: Checker, subject: str, relation: str, obj: str, what: AnnotatorAuditAction, **context: str) -> None:
    """One relation on one object, fail-closed, audited either way."""
    if not await checker(user=subject, relation=relation, obj=obj):
        audit(what, AuditOutcome.FAILURE, subject=subject, resource=obj, relation=relation, **context)
        raise lacking(subject, relation, obj)


async def _project(store: AnnotatorStore, project_id: str) -> AnnotationProject:
    project = await store.get_project(project_id)
    if project is None:
        raise ConflictError(f"annotation project {project_id} does not exist")
    return project


async def _known_time_bases(store: AnnotatorStore, state: AppState, project_id: str, caller: LakehouseCaller) -> None:
    """Keep the time base of every accepted item whose timed labels no door has read it for (a label migrated from
    seconds, on an item not opened since), read from its dataset as the publisher, so the publish writes each in its
    item's frames or samples (`annotator.item_time`).

    Raises:
        UndeclaredTimeBase: An item has no time base its dataset declares, so its timed labels name no frame or sample.
    """
    unknown = await store.timed_without_base(project_id)
    by_dataset: dict[str, list[Task]] = {}
    for task in unknown:
        by_dataset.setdefault(item_dataset(task.source.where, state.settings.default_dataset) or "", []).append(task)
    missing: list[str] = []
    for dataset, tasks in by_dataset.items():
        docs = {doc for task in tasks if (doc := doc_of(task.source.keys)) is not None}
        bases = await run_in_threadpool(read_time_bases, state, dataset or None, caller, docs)
        for task in tasks:
            base = bases.get(doc_of(task.source.keys) or "")
            if base is None:
                missing.append(task.task_id)
            else:
                await store.pin_time_base(task.task_id, base)
    if missing:
        raise UndeclaredTimeBase(
            f"annotation project {project_id} cannot be published: no frame or sample rate can be read for item(s) {sorted(missing)[:20]}, so their timed "
            "labels name no frame or sample. Their dataset must declare its time base (the descriptor's document.time_base)."
        )


@router.post("/{project_id}/events", status_code=status.HTTP_200_OK)
async def fire_project_event(
    project_id: ProjectId,
    payload: ProjectEventRequest,
    checker: CheckerDep,
    subject: CurrentSubject,
    store: StoreDep,
    runner: PublishRunnerDep,
    caller: CallerDep,
    state: StateDep,
) -> AnnotationProject:
    """Drive one project transition.

    The permission comes from `PROJECT_EDGES`; `publish` additionally crosses the lakehouse doors and, once the
    transition commits, starts the saga.
    """
    obj = f"project:{project_id}"
    # VIEW FIRST, before the project is read: which relation an event needs depends on the project's state, and every
    # answer below (absent, illegal from this state, the relation a 403 names) says something of
    # it. Someone who may not view the project gets one refusal whatever the project is.
    await require_view(checker, subject, obj, unseen_project(project_id))
    if payload.event in SYSTEM_ONLY_EVENTS:
        raise ForbiddenError(f"{payload.event} is fired by the publish saga, not by a principal, and cannot be posted over HTTP")

    current = await _project(store, project_id)
    _target, permission = project_transition(current.state, payload.event)

    # RESOLVED ONCE, here, and pinned with the publish token, so every run of this publish writes where it started.
    target: str | None = None
    if payload.event == "publish":
        try:
            target = get_annotator_settings().publish_target(current.tenant)
        except ValueError as exc:
            raise ConflictError(f"annotation project {project_id} cannot be published: {exc}") from exc
        await _check(checker, subject, "can_publish", obj, AnnotatorAuditAction.PROJECT_PUBLISH)
        # Labeling needs no lakehouse, and a publish is the one thing that does: refused here, before the project moves,
        # so its work stays as it is and the reason is the answer to the click.
        if (nowhere := get_annotator_settings().nowhere_to_publish) is not None:
            raise ConflictError(nowhere)
        await _known_time_bases(store, state, project_id, caller)
    elif permission is not None:
        await _check(checker, subject, permission, obj, AnnotatorAuditAction.PROJECT_TRANSITION, event=payload.event)

    # The store's own preconditions (every task terminal, and a non-empty project) refuse as an IllegalTransition, a 409.
    updated = await store.fire_project(project_id, event=payload.event, actor=subject, target_namespace=target)

    if payload.event == "publish":
        runner.spawn(project_id)
    audit(AnnotatorAuditAction.PROJECT_TRANSITION, AuditOutcome.SUCCESS, event=payload.event, subject=subject, resource=project_id)
    return updated


class AdjudicationRequest(BaseModel):
    """The manager's pick for one replica group — just the winning replica's id. The group comes
    from the path and the picker from the verified subject, so neither can be forged in the body."""

    task_id: Annotated[Text, Field(min_length=1, max_length=80)]


GroupId = Annotated[str, Path(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")]


async def _adjudicate(store: AnnotatorStore, checker: Checker, subject: str, project_id: str, group_id: str, task_id: str | None) -> AnnotationProject:
    await _check(checker, subject, "can_manage", f"project:{project_id}", AnnotatorAuditAction.PROJECT_ADJUDICATE)
    updated = await store.adjudicate(project_id, group=group_id, task_id=task_id, actor=subject)
    audit(AnnotatorAuditAction.PROJECT_ADJUDICATE, AuditOutcome.SUCCESS, subject=subject, resource=project_id)
    return updated


@router.put("/{project_id}/adjudications/{group_id}", status_code=status.HTTP_200_OK)
async def adjudicate_group(
    project_id: ProjectId, group_id: GroupId, payload: AdjudicationRequest, checker: CheckerDep, subject: CurrentSubject, store: StoreDep
) -> AnnotationProject:
    """Consensus v1's merge step: name ONE accepted replica of the group canonical (a pick, never a
    blend: every replica's rows still publish, and the pick is kept on the project with who made it).

    `can_manage`, not `can_review`: adjudication decides which OPINION wins, which is the manager's
    distribution authority, not a review of any single submission. PUT because re-picking while the
    project is adjudicable is the intended idempotent shape; the store refuses once provenance is
    frozen, and refuses a target that is not an accepted member of the group.
    """
    return await _adjudicate(store, checker, subject, project_id, group_id, payload.task_id)


@router.delete("/{project_id}/adjudications/{group_id}", status_code=status.HTTP_200_OK)
async def clear_adjudication(project_id: ProjectId, group_id: GroupId, checker: CheckerDep, subject: CurrentSubject, store: StoreDep) -> AnnotationProject:
    """Withdraw the pick for one group. Exists because a pick has no other exit: the publish
    refuses a stale or groupless pick, so without removal one wrong pick would wedge the publish.
    Idempotent — clearing an absent pick is a no-op — and refused once provenance is frozen."""
    return await _adjudicate(store, checker, subject, project_id, group_id, None)


@router.delete("/{project_id}/tasks/{task_id}", status_code=status.HTTP_200_OK)
async def drop_task(
    project_id: ProjectId,
    task_id: Annotated[str, Path(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")],
    checker: CheckerDep,
    subject: CurrentSubject,
    store: StoreDep,
) -> DropReceipt:
    """Remove one item from a project, with its draft.

    Exists because a send can put items into a project that can NEVER be completed (an item naming a dataset that has
    since been renamed or removed cannot be opened, claimed or skipped), and the publish precondition requires every
    task terminal.

    `can_manage`, not the annotator's own permission: discarding work is a manager act. Idempotent —
    dropping an absent task is a no-op, so a retry cannot 404 a project that is already how the
    caller wants it.
    """
    await _check(checker, subject, "can_manage", f"project:{project_id}", AnnotatorAuditAction.PROJECT_DROP_TASK)
    if await store.get_project(project_id) is None:
        raise NotFoundError(f"annotation project {project_id} does not exist")
    result = await store.drop_task(project_id, task_id)
    audit(AnnotatorAuditAction.PROJECT_DROP_TASK, AuditOutcome.SUCCESS, subject=subject, resource=project_id)
    return DropReceipt.model_validate(result.model_dump())


def _read_at(state: AppState, item: SendItem) -> ItemsOf:
    """Where a sent item was read: its dataset, the default's where it names none, and the table of it the sender names."""
    return ItemsOf(item_dataset(item.source.where, state.settings.default_dataset) or "", item.source.table)


def _refuse_unknown_datasets(state: AppState, payload: SendItemsRequest, caller: LakehouseCaller) -> dict[ItemsOf, InputTable | None]:
    """Refuse the WHOLE send if any item names a media dataset that does not resolve; else each one's input table.

    Removal (`DELETE .../tasks/{id}`) is the escape hatch; this is the thing that stops the trap
    being set. An item naming a dataset that was renamed or removed cannot be opened on the canvas,
    so it can never be claimed, submitted or skipped — and the publish precondition requires EVERY
    task terminal, so one of them wedges the project. Creating it is the mistake; refusing at send
    is where it costs nothing.

    The catalog is asked, as the sender (`annotator.corpus.input_tables`): a dataset the sender cannot see is
    one their items could never open, and each one it shows names the governed table an item's captured version is of, which
    the send stamps on the item (`ItemSource.table`).

    An UNVERIFIABLE source refuses the send (503): the check is whether the sender may read what they send, and a check
    that did not run proves nothing (zero trust fails closed). The sender tries again once the catalog answers.
    """
    places = {place for item in payload.items if (place := _read_at(state, item)).dataset}
    names = sorted({place.dataset for place in places})
    if read_only := not_annotatable(state, names):
        raise ConflictError("nothing was sent: " + "; ".join(read_only))
    inputs = input_tables(state, places, caller)
    if inputs is None:
        raise ServiceUnavailableError("the catalog could not be consulted about the items' datasets, so nothing was sent: try again")
    if inputs.refused:
        raise ConflictError("nothing was sent: " + "; ".join(inputs.refused[name] for name in sorted(inputs.refused)))
    found = {place.dataset for place in inputs.found}
    if unseen := [name for name in names if name not in found]:
        raise ConflictError(f"dataset(s) {unseen} do not exist or cannot be read — an item naming one could never be opened, claimed or completed")
    return inputs.found


def _refuse_unheld_versions(state: AppState, payload: SendItemsRequest, tables: dict[ItemsOf, InputTable | None], caller: LakehouseCaller) -> None:
    """Refuse the WHOLE send (409) when an item names a version its table does not have.

    The version an item carries is the sender's: the version of the table they were looking at, which the publish then
    names as its run's input. So the server holds it to the catalog before anything is written: the table the send
    stamps (`ItemSource.table`) must have that version, as the sender reads it. A version of an item whose source names
    no table is never an input, and the send drops it. Unverifiable is a 503, as `_refuse_unknown_datasets` is.
    """
    captured = {
        (table.name, item.source.dataset_version)
        for item in payload.items
        if item.source.dataset_version is not None and (table := tables.get(_read_at(state, item))) is not None
    }
    if not captured:
        return
    unheld = unheld_versions(state, captured, caller)
    if unheld is None:
        raise ServiceUnavailableError("the catalog could not be consulted about the items' versions, so nothing was sent: try again")
    if unheld:
        raise ConflictError(f"the catalog holds no {', '.join(unheld)}: send the items again from what the dataset shows now")


#: What `send` stamps onto a pre-annotation's `source`: a free-form provenance string written by the SERVER, which
#: `publish` carries through verbatim. "bulk" is the honest word — a human chose the label, but chose it for a selection
#: rather than for this item.
BULK_SOURCE: Final[str] = "bulk"


def _item_time_bases(state: AppState, payload: SendItemsRequest, caller: LakehouseCaller) -> list[TimeBase | None]:
    """Each item's time base, as its dataset declares it and the sender reads it (`annotator.item_time`), aligned with
    ``payload.items``: None for an item of a picture or a text, and for one whose dataset declares none.

    Raises:
        ForeignTimeBase: An item's media states a base other than the one its dataset declares.
    """
    wanted: dict[str, set[str]] = {}
    for item in payload.items:
        doc = doc_of(item.source.keys)
        dataset = item_dataset(item.source.where, state.settings.default_dataset)
        if item.media.kind in TIMED_KINDS and doc is not None and dataset is not None:
            wanted.setdefault(dataset, set()).add(doc)
    read = {dataset: read_time_bases(state, dataset, caller, docs) for dataset, docs in wanted.items()}
    bases: list[TimeBase | None] = []
    for index, item in enumerate(payload.items):
        doc, dataset = doc_of(item.source.keys), item_dataset(item.source.where, state.settings.default_dataset)
        base = read.get(dataset or "", {}).get(doc or "")
        if item.media.time_base is not None:
            held_to(item.media.time_base, base, what=f"item {index + 1} of {len(payload.items)}'s media")
        bases.append(base)
    return bases


def _validated_predictions(project: AnnotationProject, payload: SendItemsRequest, bases: list[TimeBase | None]) -> list[list[Shape]]:
    """Every item's pre-annotations, checked against the project's taxonomy and stamped, a timed one with its item's time
    base (``bases``, aligned with the items).

    Returns one list per item, positionally aligned with ``payload.items``. Raises before returning
    if ANY item violates, so the caller can write knowing the whole send is legal.

    The taxonomy check is `membership_violation` — the same function import and submit use, shared
    rather than reimplemented so the three stages cannot drift. A bulk action is the worst possible
    place to leak an invented label: one click is five hundred rows.
    """
    out: list[list[Shape]] = []
    for index, item in enumerate(payload.items):
        # `source` is set HERE and nowhere else: `PredictionShape` does not declare it.
        shapes = [
            Shape(
                **shape.model_dump(exclude={"time_base"}),
                time_base=None
                if shape.time_start is None
                else held_to(shape.time_base, bases[index], what=f"item {index + 1} of {len(payload.items)}'s prediction"),
                source=BULK_SOURCE,
            )
            for shape in item.prediction
        ]
        violation = membership_violation(project.ontology, [ShapeLike.model_validate(s.model_dump()) for s in shapes])
        if violation is not None:
            raise ConflictError(f"item {index + 1} of {len(payload.items)}: {violation}")
        out.append(shapes)
    return out


async def _chosen(
    store: AnnotatorStore, project_id: str, payload: SendItemsRequest, tables: list[InputTable | None], subject: str, *, default: str | None
) -> list[Chosen]:
    """Who chose each item, positionally aligned with ``payload.items``: sampling, for an item the proposal the send
    names chose (with its reason, read from the proposal the server kept) among the rows of its table, and the sender for
    every other. ``tables`` are the items' own, as the catalog showed them.

    Raises:
        NoSuchProposal: The send names a proposal that is not one the sender was given for this project.
    """
    by_person = Chosen(by="person")
    if payload.proposal is None:
        return [by_person] * len(payload.items)
    proposal = await store.proposal_of(project_id, payload.proposal, subject)
    if proposal is None:
        raise NoSuchProposal(project_id, payload.proposal)
    proposed = {item.key: item for item in proposal.chosen}
    chosen: list[Chosen] = []
    for item, table in zip(payload.items, tables, strict=True):
        among = ((item.source.where or default), table.name if table else None) == (proposal.dataset, proposal.table)
        pick = proposed.get(item.source.keys[0]) if item.source.keys and among else None
        chosen.append(by_person if pick is None else Chosen(by="sampling", kind=pick.kind, score=pick.score, model=pick.model))
    return chosen


@router.post("/{project_id}/items", status_code=status.HTTP_201_CREATED)
async def send_items(
    caller: CallerDep,
    project_id: ProjectId,
    payload: SendItemsRequest,
    state: StateDep,
    checker: CheckerDep,
    authz: AuthorizerDep,
    subject: CurrentSubject,
    store: StoreDep,
) -> SendReceipt:
    """Send items into the project as tasks, in one transaction.

    Idempotent on the task id: an item already in this project reports as not created, and one whose id belongs to
    another project refuses the whole send, writing nothing.
    """
    # The roles first: the refusals below say whether the project exists and which state it is in.
    await require_view(checker, subject, f"project:{project_id}", unseen_project(project_id))
    await _check(checker, subject, "can_send_items", f"project:{project_id}", AnnotatorAuditAction.PROJECT_SEND)
    named = {item_dataset(item.source.where, state.settings.default_dataset) or "" for item in payload.items} - {""}
    await require_read(state.settings.sources, checker, subject, sorted(named))
    project = await _project(store, project_id)
    if project.state not in PROJECT_SEND_STATES:
        # Checked here as well as in the store so the catalog is not asked about a send that cannot land.
        raise ConflictError(
            f"this project {PROJECT_STATE_WORDS[project.state]}: items are sent to one that is a draft or open for labeling", extensions={"project": project_id}
        )

    # REFUSE an item whose media dataset does not resolve. Deliberately after the role check: the refusal names
    # datasets, which an unauthorised caller must not be able to enumerate. Off the loop: the catalog is asked
    # synchronously per named dataset.
    tables = await run_in_threadpool(_refuse_unknown_datasets, state, payload, caller)
    await run_in_threadpool(_refuse_unheld_versions, state, payload, tables, caller)

    # Consensus v1: N>1 makes N independent replicas per source item. Refused here early on the project as read; the
    # store makes the replicas and checks the cap again on the project its transaction holds.
    if len(payload.items) * project.consensus_n > SEND_CAP:
        raise ConflictError(f"{len(payload.items)} items × consensus_n={project.consensus_n} exceeds the {SEND_CAP}-task send cap — split the send")

    # Every prediction validated against the project's taxonomy and stamped BEFORE anything is written: a half-applied
    # bulk action is worse than a refused one. The store judges them again against the ontology it holds.
    bases = await run_in_threadpool(_item_time_bases, state, payload, caller)
    predictions = _validated_predictions(project, payload, bases)
    input_of = [tables.get(_read_at(state, item)) for item in payload.items]
    chosen = await _chosen(store, project_id, payload, input_of, subject, default=state.settings.default_dataset)

    # One task per item, built from the two client-supplied descriptive fields. Every provenance and state field takes its
    # model default, so a sender cannot pre-set `state=accepted` or name another annotator; what the task captures from
    # the project (review, lease, ontology, its replicas) the store decides on the row it locks (`send_tasks`).
    tasks: list[Task] = []
    for index, item in enumerate(payload.items):
        # The input table is named as the catalog showed it, and a version is kept only as a version of that table, which
        # `_refuse_unheld_versions` checked the catalog holds.
        table = input_of[index]
        source = ItemSource.model_validate(
            item.source.model_dump()
            | {
                "table": table.name if table else None,
                "table_uuid": table.uuid if table else None,
                "dataset_version": item.source.dataset_version if table else None,
                # The dataset by its name, the default's too: one item of a row whether the sender named it or not.
                "where": item_dataset(item.source.where, state.settings.default_dataset),
            }
        )
        # Every replica of a group gets the SAME suggestion: consensus asks several people the same question.
        tasks.append(
            Task(
                task_id=item.task_id or sent_id(index),
                project_id=project_id,
                source=source,
                media=item.media.model_copy(update={"time_base": bases[index]}),
                prediction=predictions[index],
                chosen=chosen[index],
            )
        )

    created = await store.send_tasks(project_id, tasks, cap=SEND_CAP, default_tables={table.name for table in input_of if table and table.default})

    # BIND each corpus the items come from to this project (`corpus:<dataset>#project`), so the people who annotate
    # here may write that corpus's annotations through the workbench (`can_annotate` on the corpus). The send's own
    # `can_send_items` is the model's `can_bind_corpus`, so no second check is asked. Written once the tasks are, and
    # idempotent, so a send retried after a failure here binds what the first one could not.
    if authz is not None:
        corpora = sorted({item_dataset(item.source.where, state.settings.default_dataset) or "" for item in payload.items} - {""})
        await authz.write(Grant(user=f"project:{project_id}", relation="project", object=f"corpus:{name}") for name in corpora)

    audit(AnnotatorAuditAction.PROJECT_SEND, AuditOutcome.SUCCESS, subject=subject, resource=project_id)
    made = set(created)
    already = sum(1 for task in tasks if task.task_id not in made and not any(c.startswith(f"{task.task_id}-r") for c in made))
    return SendReceipt(sent=len(payload.items), created=len(created), already=already, task_ids=created)


class TaskInclude(StrEnum):
    """What extra payload the task listing carries. A closed set makes a typo a 422 naming the legal values instead of a
    200 carrying the wrong shape."""

    #: A page of the tasks' whole documents, each with its legal events, and the page's counts.
    DETAILS = "details"
    #: Each person's part in the project over all its items.
    CONTRIBUTORS = "contributors"
    #: How many items wait for the caller's labeling and review, and how many hold work (`task_query.Waiting`).
    WAITING = "waiting"
    #: With `details`, each item's work as a bulk label reads it (`task_query.ItemWork`), or null where the caller may not
    #: read that item's work (`tasks.reads_work`).
    WORK = "work"
    #: With `details`, what the project's judge said of each listed item's submission (`annotator.judgement`), the
    #: filter's counts of them, and whether a judge can be asked (ADR 0026).
    JUDGE = "judge"
    #: With `details`, the score the project's sampling model gave each listed item (`annotator.sampling`), the filter's
    #: counts of them, and whether the project's strategy can be followed (ADR 0034).
    SAMPLING = "sampling"


#: The most principals one answer names (`people`): a page of 200 items names a few people in practice.
MAX_NAMED: Final = 1000

TextFilter = Annotated[Text | None, Query(min_length=1, max_length=MAX_FILTER)]


def _judge_of(project: AnnotationProject | None, endpoint: ModelEndpoint, counts: JudgeCounts) -> JudgeState:
    """Whether the project's judge can be asked, the reason when it cannot, and how it has read the listed filter."""
    model = project.judge_model if project else ""
    if not model:
        return JudgeState(model="", available=False, reason=NO_JUDGE, **counts.model_dump())
    if not endpoint.configured:
        return JudgeState(model=model, available=False, reason=NO_ENDPOINT, **counts.model_dump())
    return JudgeState(model=model, available=True, reason="", **counts.model_dump())


def _sampling_of(project: AnnotationProject | None, endpoint: ModelEndpoint, counts: SamplingCounts) -> SamplingState:
    """The project's strategy and model, whether the strategy can be followed and why not, and how its model has read
    the listed filter."""
    if project is None:
        return SamplingState(strategy=SamplingStrategy.OFF, model="", available=False, reason=SAMPLING_OFF, asks=False, **counts.model_dump())
    reason = why_unavailable(project, endpoint, scored=counts.scored, measured=counts.measured)
    asks = project.sampling in SCORED and bool(project.sampling_model) and endpoint.configured
    return SamplingState(
        strategy=project.sampling, model=project.sampling_model, available=reason is None, reason=reason or "", asks=asks, **counts.model_dump()
    )


def _details(tasks: list[Task], facts: list[CallerFacts], page: TaskPage, *, includes: set[TaskInclude]) -> list[dict[str, Any]]:
    """Each listed item as the listing answers it: its document, what the caller may fire on it, and what ``includes``
    asks beside it."""
    details: list[dict[str, Any]] = []
    for task, mine in zip(tasks, facts, strict=True):
        # A verdict says what the item's labels are, so it is read by who reads the work and no one else.
        readable = work_readable(task, mine)
        detail = {**task.model_dump(mode="json"), "legal_events": caller_events(task, mine), "work_readable": readable}
        if TaskInclude.WORK in includes:
            # An item with no draft yet is at revision 0 with no tags.
            work = page.work.get(task.task_id, ItemWork(revision=0, tags=[], tags_cut=False, proposals=0))
            detail["work"] = work.model_dump(mode="json") if readable else None
        if TaskInclude.JUDGE in includes:
            verdict = page.judgements.get(task.task_id) if readable else None
            detail["judgement"] = verdict.model_dump(mode="json") if verdict else None
        if TaskInclude.SAMPLING in includes:
            # Neither number says anything of anyone's labels: whoever may view the item reads them.
            known = page.samplings.get(task.task_id)
            detail["sampling"] = known.model_dump(mode="json") if known else None
        details.append(detail)
    return details


TaskIncludes = Annotated[list[TaskInclude] | None, Query(max_length=len(TaskInclude))]
PageLimit = Annotated[int, Query(ge=1, le=200)]
PageOffset = Annotated[int, Query(ge=0, le=MAX_OFFSET)]


async def task_filter(
    task: Annotated[list[TaskId] | None, Query(max_length=MAX_NAMED_TASKS)] = None,
    state: Annotated[list[TaskState] | None, Query(max_length=len(TaskState))] = None,
    assignee: TextFilter = None,
    reviewer: TextFilter = None,
    submitter: TextFilter = None,
    not_submitter: TextFilter = None,
    holder: TextFilter = None,
    open_to: TextFilter = None,
    label: TextFilter = None,
    dataset: TextFilter = None,
    group: TextFilter = None,
    replicas: bool = False,
    has_work: bool | None = None,
    scored: bool | None = None,
    measured: bool | None = None,
    date: DateField = DateField.UPDATED,
    since: AwareDatetime | None = None,
    until: AwareDatetime | None = None,
) -> TaskFilter:
    """Which of a project's items a listing answers, from its query (`task_query.TaskFilter`)."""
    return TaskFilter(
        tasks=task,
        states=list(dict.fromkeys(state or [])),
        assignee=assignee,
        reviewer=reviewer,
        submitter=submitter,
        not_submitter=not_submitter,
        holder=holder,
        open_to=open_to,
        label=label,
        dataset=dataset,
        group=group,
        replicas=replicas,
        has_work=has_work,
        scored=scored,
        measured=measured,
        date_field=date,
        since=since,
        until=until,
    )


FilterDep = Annotated[TaskFilter, Depends(task_filter)]


class PageAsk(BaseModel):
    """The page a listing answers of a filter: in which order, how many from where, or the page around one item."""

    sort: TaskSort = TaskSort.ITEM
    order: SortOrder = SortOrder.ASC
    limit: int = 100
    offset: int = 0
    around: str | None = None


async def _listing(
    store: AnnotatorStore,
    checker: Checker,
    subject: str,
    endpoint: ModelEndpoint,
    project_id: str,
    filters: TaskFilter,
    ask: PageAsk,
    includes: set[TaskInclude],
) -> dict[str, Any]:
    """The listing of ``project_id`` under ``filters``, as `list_project_tasks` answers it (its docstring), before its
    model: the caller may view the project."""
    details_asked = TaskInclude.DETAILS in includes
    index, page, tasks, contributors = await store.task_page(
        project_id,
        filters,
        sort=ask.sort,
        order=ask.order,
        limit=ask.limit,
        offset=ask.offset,
        around=ask.around,
        extras=PageExtras(
            items=details_asked,
            work=details_asked and TaskInclude.WORK in includes,
            judge=details_asked and TaskInclude.JUDGE in includes,
            sampling=details_asked and TaskInclude.SAMPLING in includes,
            contributors=TaskInclude.CONTRIBUTORS in includes,
            waiting_for=subject if TaskInclude.WAITING in includes else None,
        ),
    )
    listing: dict[str, Any] = index.model_dump(mode="json")
    named: set[str] = set()
    if details_asked:
        # What THIS caller may fire on each item (`machines.caller_events`): exactly what the task door would accept from
        # them now, by the one rule it refuses by (`machines.event_refusal`), from facts read once for the page. A race
        # (the rows moving before the click) and an `assign` whose recipient worked another replica are still the door's.
        project = await store.get_project(project_id)
        facts = await caller_facts(store, checker, subject, project, tasks)
        details = _details(tasks, facts, page, includes=includes)
        found = {d["task_id"] for d in details}
        listing |= {
            "details": details,
            "missing": [tid for tid in page.task_ids if tid not in found],
            "matched": page.matched,
            "state_counts": {str(k): v for k, v in page.state_counts.items()},
            "offset": page.offset,
            "position": page.position,
            "datasets": page.datasets,
        }
        if TaskInclude.JUDGE in includes and page.judged is not None:
            listing["judge"] = _judge_of(project, endpoint, page.judged).model_dump(mode="json")
        if TaskInclude.SAMPLING in includes and page.sampled is not None:
            listing["sampling"] = _sampling_of(project, endpoint, page.sampled).model_dump(mode="json")
        named |= principals_in(details)
    if page.waiting is not None:
        listing["waiting"] = page.waiting.model_dump()
    if contributors is not None:
        listing["contributors"] = [c.model_dump() for c in contributors]
        named |= {c.principal for c in contributors}
    if named:
        listing["people"] = await store.names_of(sorted(named)[:MAX_NAMED])
    return listing


# `exclude_unset`: the plain listing publishes FOUR keys; each `include` adds its own.
@router.get("/{project_id}/tasks", response_model_exclude_unset=True)
async def list_project_tasks(
    project_id: ProjectId,
    checker: CheckerDep,
    subject: CurrentSubject,
    store: StoreDep,
    endpoint: EndpointDep,
    filters: FilterDep,
    include: TaskIncludes = None,
    sort: TaskSort = TaskSort.ITEM,
    order: SortOrder = SortOrder.ASC,
    limit: PageLimit = 100,
    offset: PageOffset = 0,
    around: TextFilter = None,
) -> TaskListing:
    """The task index plus the publish precondition, and with ``include=details`` one filtered, sorted page of the items.

    The index and the precondition are read over every task whatever the filter (a page that changed `may_publish`
    would be a far worse bug than an unpaged listing), but where ``task`` names items: every number is then of those
    alone, which is all that is read, and ``may_publish`` is false, being unknown. ``include=details`` filters, orders and pages in Postgres
    (`annotator.state.task_query`): ``matched`` items match, ``state_counts`` is what each state would leave under the
    other filters, ``offset`` is where the page starts, and with ``around`` the page is the one holding that item near its
    middle, at ``position``. Each item comes with its ``legal_events``, what the caller may fire on it now
    (`machines.caller_events`), the single source every screen renders its actions from, and with ``include=work`` its
    ``work`` (its draft's revision and whole-item tags, from the same snapshot). ``include=contributors`` adds each
    person's part over all items, and ``include=waiting`` how many items wait for the caller. Every principal the answer names is in ``people`` with the name they last wrote under,
    where one is kept (`annotator.people`).
    """
    await require_view(checker, subject, f"project:{project_id}", unseen_project(project_id))
    ask = PageAsk(sort=sort, order=order, limit=limit, offset=offset, around=around)
    listing = await _listing(store, checker, subject, endpoint, project_id, filters, ask, set(include or []))
    return TaskListing.model_validate(listing)


@router.get("/{project_id}/tasks/{task_id}/similar", response_model_exclude_unset=True, dependencies=[READS_DATASET])
async def list_similar_tasks(
    request: Request,
    project_id: ProjectId,
    task_id: TaskId,
    caller: CallerDep,
    state: StateDep,
    checker: CheckerDep,
    subject: CurrentSubject,
    store: StoreDep,
    endpoint: EndpointDep,
    filters: FilterDep,
    include: TaskIncludes = None,
    limit: PageLimit = 100,
    offset: PageOffset = 0,
    around: TextFilter = None,
) -> TaskListing:
    """The project's items most like ``task_id``'s, nearest first, as `list_project_tasks` lists them under the same
    filters, with ``similar`` saying what they were found in.

    The query is the item's own stored vector, in the vectors its dataset declares for it (`annotator.similar`): the
    `MAX_NEIGHBOURS` rows of its own table nearest it are asked of Lance, read as the caller, and narrowed to the project's
    items the filters keep (for a labeler, `open_to` them), so a project's item farther out than that is not listed.
    Asked in this order: 404 unless the caller may view the project and the item is its; 403 unless they may read the
    item's dataset. Where the dataset declares no vectors, or the item holds none, it lists no item and ``similar``
    says why: a state of the dataset, not a refused request. 503 where the read outlasts its time
    (`workbench.lancekit.timed_reads`).
    """
    await require_view(checker, subject, f"project:{project_id}", unseen_project(project_id))
    seed = await store.get_task(task_id)
    unit = work_unit(seed) if seed is not None and seed.project_id == project_id else None
    if seed is None or unit is None:
        raise NotFoundError(unseen_task(task_id))
    dataset = item_dataset(seed.source.where, state.settings.default_dataset)
    if dataset is None:
        raise NotFoundError(unseen_task(task_id))
    await require_read(state.settings.sources, checker, subject, [dataset])
    ask = PageAsk(limit=limit, offset=offset, around=around)
    try:
        timed = state.searches.of("finding similar items")
        near = await timed.run(lambda: neighbours(state, caller, dataset, unit, seed.source.table), request.is_disconnected)
    except NothingToCompare as nothing:
        # A state of the dataset the read describes: the listing of no item, and why.
        narrowed = filters.model_copy(update={"near": Near(dataset=dataset, default=state.settings.default_dataset, units=[])})
        listing = await _listing(store, checker, subject, endpoint, project_id, narrowed, ask, set(include or []))
        listing["similar"] = SimilarTo(task_id=task_id, vectors=None, model=None, compared=0, reason=str(nothing)).model_dump(mode="json")
        return TaskListing.model_validate(listing)
    narrowed = filters.model_copy(
        update={"near": Near(dataset=near.dataset, default=state.settings.default_dataset, table=near.table, default_table=near.items_table, units=near.units)}
    )
    listing = await _listing(store, checker, subject, endpoint, project_id, narrowed, ask, set(include or []))
    listing["similar"] = SimilarTo(task_id=task_id, vectors=near.vectors, model=near.model, compared=len(near.units)).model_dump(mode="json")
    return TaskListing.model_validate(listing)
