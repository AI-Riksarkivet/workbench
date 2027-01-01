"""The annotator's state store: its projects, tasks, drafts and claims, as rows in its own Postgres.

Workflow state with claims and leases is transactional row state, so it lives in a relational database the annotator
owns (a database of the platform's PostgreSQL, which the chart's `state` names), reached directly with psycopg. Work in progress is kept here too: each
task's draft is the one store of the labels people make (the canvas reads and saves it through `annotator.annotations`,
each save kept in a bounded history), and nothing reaches the lakehouse until a publish writes the project's accepted
work through the catalog's doors (`annotator.projects.lakehouse`).

**A transition is one transaction.** It locks the project row, then the task row (`SELECT … FOR UPDATE`), applies the
pure machine (`annotator.projects.machines`), writes and commits. The row lock is what serialises two people acting
on one task: of two concurrent claims exactly one finds the task unassigned. Every rule that depends on the task's
own rows (who holds the claim, who submitted, whether the project is frozen) is checked inside that transaction, on
rows that cannot move under the check; the HTTP layer's check of the same rules on its own read is what gives a 403
its reason, and is never what decides.

**One lock order, so no two transactions deadlock on each other's rows:** a project before its tasks, and several rows
of one table always in key order — a consensus group's replicas and a send's tasks and groups by id. A task transition
takes its project `FOR SHARE`, so it cannot interleave with a project write (`FOR NO KEY UPDATE`): a task cannot move
while a publish checks that every task is terminal, and none moves once the project is frozen with a publish.

**A publish run holds a lease on its project's row, never a connection** (`claim_publishes`, `renew_publish`,
`release_publish`): every store call takes a pooled connection for one transaction and gives it back, so no connection
is held across a call to the catalog. **An export's run holds one on the export's own row** (`claim_exports`), and writes
that row alone, so nobody saving an item waits for it. What either writes is read a part of the items at a time
(`publish_part`), each part a transaction of its own. An item reopened while it is being written ends the export, in the
transaction that reopens it (`_items_changed`).

**What a query answers is not stored:** a project's counts, its task index and whether it may publish are read from
the task rows in the same transaction (`task_states`).

**A lease has no timer.** A claim is its holder and an expiry; one past its expiry is unassigned to every reader
(`task_states`, `machines.lapse_expired_claim`, both against the database's clock), and its `lease_expired` edge is
written the next time the row is locked.
"""

from __future__ import annotations

import asyncio
import itertools
import json
import logging
import operator
from collections import deque
from collections.abc import AsyncGenerator, Awaitable, Callable, Collection, Iterable, Sequence
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from http import HTTPStatus
from typing import TYPE_CHECKING, Any, Final, Literal, cast, get_args

import psycopg.errors
from psycopg import AsyncConnection, sql
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool, PoolTimeout
from pydantic import BaseModel, ConfigDict, Field, SkipValidation
from pydantic import ValidationError as PydanticValidationError

from annotator.judgement import Judgement, Verdict, agreed_with
from annotator.projects import auto_accept, issued
from annotator.projects.label_format import LABEL_FORMAT_VERSION
from annotator.projects.machines import (
    EDIT_PERMISSION,
    FROZEN_PROJECT_STATES,
    LEAVES_TERMINAL,
    ONTOLOGY_FIELD,
    PROJECT_EXPORT_STATES,
    PROJECT_SEND_STATES,
    PROJECT_STATE_WORDS,
    SETTLES_PROPOSALS,
    IllegalTransition,
    closed_for_good,
    edit_violation,
    identity_violation,
    lapse_expired_claim,
    project_transition,
    refuse_unreadable_ontology,
    submit_target,
    task_transition,
    unsettled_proposals,
)
from annotator.projects.models import (
    MAX_EXPORT_TARGETS,
    MAX_EXPORTS_KEPT,
    MODEL_SOURCE,
    PROPOSED,
    REVIEW_ACTIONS,
    TERMINAL_TASK_STATES,
    AbandonedPublish,
    Adjudication,
    AnnotationProject,
    AutoCheck,
    Draft,
    DraftOrigin,
    ExportKind,
    ExportState,
    ExportTarget,
    Link,
    ProjectExport,
    ProjectSettings,
    ProjectState,
    PublishBatch,
    PublishFence,
    PublishFenced,
    PublishLineage,
    PublishRecord,
    PublishWrites,
    ReviewNote,
    Shape,
    Task,
    TaskState,
    Transition,
    labels_of,
    new_id,
)
from annotator.projects.ontology import (
    NAMED_IN_A_REFUSAL,
    LabelOntology,
    LinkLike,
    MediaKind,
    ShapeLike,
    ShapeType,
    membership_violation,
    unmarkable,
    unmarked_kinds,
    validate_against_ontology,
)
from annotator.sampling import KEPT_PROPOSALS, ItemKey, Measure, Novelty, Proposal, Sampling, Score
from annotator.state.migrate import require_schema
from annotator.state.outcomes import ModelOutcomes, model_outcomes
from annotator.state.task_query import (
    Contributor,
    PageExtras,
    ProjectWaiting,
    SortOrder,
    TaskFilter,
    TaskPage,
    TaskSort,
    UnfinishedPublish,
    contributors_of,
    judgements_of,
    page_of,
    samplings_of,
    waiting_among,
    waiting_of,
    work_of,
)
from annotator.text import storable_json, storable_text
from workbench.descriptors import PersonDescriptor
from workbench.exceptions import ConflictError, DomainError, NotFoundError, ServiceUnavailableError, UnprocessableError
from workbench.governed.pooled import atransaction, watched
from workbench.governed.secret_store import CONNECTION_LIFETIME_SECONDS, PoolLogins
from workbench.media_time import TimeBase
from workbench.signals import Bound


if TYPE_CHECKING:
    from annotator.core.config import AnnotatorSettings


logger = logging.getLogger(__name__)

type Connection = AsyncConnection[tuple[Any, ...]]

#: The project states a task may still be dropped in. Past `frozen` the answer set is closed and a publish is being
#: prepared against it, so removing an item would change what the publish holds after it was planned.
DROPPABLE_STATES: Final = frozenset({ProjectState.DRAFT, ProjectState.LABELING})


#: The most shapes, links and serialized bytes one task's draft holds. The draft is one document, rewritten whole on
#: every save, so these bound what a save writes and what a read serves. Ten thousand shapes is a densely word-boxed
#: page (measured: a box serializes to about 470 bytes, so 10,000 of them are about 4.7 MB); the bytes cap, 8 MiB, leaves
#: such a page room for its texts and holds a draft of fewer shapes that carry long texts or polygons. An item that needs more is the "one row per shape for
#: very large items" the owner deferred until it is needed.
MAX_DRAFT_SHAPES: Final = 10_000
MAX_DRAFT_LINKS: Final = 10_000
MAX_DRAFT_BYTES: Final = 8 * 1024 * 1024

#: The saves of one task the history keeps: at most this many, and at most `MAX_HISTORY_BYTES` of them. Fifty covers a
#: working session of the canvas's autosaves (one after each pause in the work) and the twenty the history panel lists
#: at first.
MAX_DRAFT_HISTORY: Final = 50

#: The most bytes of changes one task's history keeps. A history row holds its save's REVERSE change (the shapes as they
#: were before it, for every shape it changed or removed, the ids it added, and the links before it when they changed),
#: not a copy of the draft, and a past save is rebuilt from the draft by undoing the saves after it. An autosave's change
#: is a few rows, about a kilobyte, so fifty of them cost about 50 KB; the bound holds the rare saves that replace a large
#: part of the work. A task's worst case is then one capped draft and this much history: 8 + 8 = 16 MiB, where fifty
#: whole copies would have been 50 × 8 = 400 MiB.
MAX_HISTORY_BYTES: Final = 8 * 1024 * 1024

#: The PostgreSQL channel every change of a project's items is announced on (`annotator.live`). An announcement is a
#: NOTIFY made inside the transaction that writes the change, so the database delivers it when that transaction commits
#: and never for one rolled back, to every replica's listening session. Its payload names what changed (a kind, a
#: project, a task) and carries none of it: a browser told of a change reads it at the doors.
LIVE_CHANNEL: Final = "annotator_live"
#: The connection pool's name, in its threads' names and its telemetry.
_POOL_NAME: Final = "annotator-state"

#: How long one listening session lasts before the next replaces it. A new connection's login is good for at least a
#: pooled connection's lifetime (`PoolLogins`), so a session of half that ends well before the secret store drops it.
LISTEN_SECONDS: Final = CONNECTION_LIFETIME_SECONDS / 2

#: How long a replaced listening session is still read once the next one listens: what the database sent it before
#: then is on its way to this process, and is delivered before the session closes.
_LISTEN_HANDOVER_SECONDS: Final = 0.5

#: libpq's TCP keepalive for a listening session, which sends nothing of its own while it waits: a server that went away
#: without closing is found within about 25 s (10 idle, then 3 probes 5 s apart) rather than at the session's end.
_LISTEN_KEEPALIVE: Final[dict[str, int]] = {"keepalives": 1, "keepalives_idle": 10, "keepalives_interval": 5, "keepalives_count": 3}


class DraftTooLarge(DomainError):
    """A change that would take a task's draft past one of its caps."""

    status_code = HTTPStatus.REQUEST_ENTITY_TOO_LARGE
    title = "Content Too Large"
    problem_type = "about:blank#draft-too-large"


#: A change of a draft: given the draft the transaction read (None before the first save) and the database's clock,
#: the shapes and links it holds next. It may raise to refuse, and then nothing is written.
type DraftChange = Callable[[Draft | None, datetime], tuple[list[Shape], list[Link]]]


class DraftRevision(BaseModel):
    """One kept save of a task's draft: its revision, when and by whom it was saved, and how many shapes it held."""

    revision: int
    saved_at: datetime
    author: str
    shapes: int


class ReverseChange(BaseModel):
    """What undoes one save: the shapes as they were before it (each one it changed or removed), the ids of the shapes it
    added, and the links before it when it changed them."""

    restore: list[Shape] = Field(default_factory=list)
    remove: list[str] = Field(default_factory=list)
    links: list[Link] | None = None

    @classmethod
    def of(cls, before: Draft | None, shapes: list[Shape], links: list[Link]) -> ReverseChange:
        prior = {s.shape_id: s for s in (before.shapes if before else [])}
        after = {s.shape_id: s for s in shapes}
        prior_links = before.links if before else []
        return cls(
            restore=[s for sid, s in prior.items() if after.get(sid) != s],
            remove=[sid for sid in after if sid not in prior],
            links=prior_links if prior_links != links else None,
        )

    def undo(self, shapes: list[Shape], links: list[Link]) -> tuple[list[Shape], list[Link]]:
        """The shapes and links before the save, from those after it. A shape the save removed comes back after the others."""
        gone = set(self.remove)
        kept = {s.shape_id: s for s in shapes if s.shape_id not in gone}
        for shape in self.restore:
            kept[shape.shape_id] = shape
        return list(kept.values()), list(links if self.links is None else self.links)


def _stored(kind: str, document: Any) -> Jsonb:
    """``document`` as the store writes it: THE write boundary every jsonb value passes. Its text is serialised and
    checked once (`annotator.text.storable_json`), and that checked text is what is sent, so nothing can come between
    the check and the write; ``kind`` names the document in a refusal."""
    text = storable_json(kind, document)
    return Jsonb(document, dumps=lambda _document: text)


def _read_draft(document: dict[str, Any]) -> Draft:
    """A stored draft, read only when it names the label format this annotator reads.

    The release's migration names the format of every draft written before the version was named, and the database
    holds every draft to name one (`schema.sql`), so a draft naming none is not one this annotator wrote; one naming
    another was written by an annotator of another label format. Either is refused by name rather than read as this one.

    Raises:
        ConflictError: The draft names no label format version, or another than :data:`LABEL_FORMAT_VERSION`.
    """
    _require_this_format(document.get("task_id"), document.get("format_version"))
    return Draft.model_validate(document)


def _require_this_format(task_id: str | None, named: int | None) -> None:
    if named is None:
        raise ConflictError(f"the draft of task {task_id} names no label format version", extensions={"task": task_id})
    if named != LABEL_FORMAT_VERSION:
        raise ConflictError(
            f"the draft of task {task_id} is label format {named}, and this annotator reads label format {LABEL_FORMAT_VERSION}", extensions={"task": task_id}
        )


def _stored_draft(draft: Draft) -> Jsonb:
    """The draft as it is written, once it fits its caps: its size is the size of the text written."""
    if len(draft.shapes) > MAX_DRAFT_SHAPES:
        raise DraftTooLarge(f"this change leaves the task's work at {len(draft.shapes)} shapes, past its cap of {MAX_DRAFT_SHAPES} shapes")
    if len(draft.links) > MAX_DRAFT_LINKS:
        raise DraftTooLarge(f"this change leaves the task's work at {len(draft.links)} links, past its cap of {MAX_DRAFT_LINKS} links")
    text = storable_json("the task's work", draft.model_dump(mode="json"))
    size = len(text.encode())
    if size > MAX_DRAFT_BYTES:
        raise DraftTooLarge(f"this change leaves the task's work at {size} bytes, past its cap of {MAX_DRAFT_BYTES} bytes")
    return Jsonb(None, dumps=lambda _document: text)


class ClaimedExport(BaseModel):
    """An export a run claimed: its project, and how many claims it has had since a batch was last written."""

    project_id: str
    attempts: int


class TaskIndex(BaseModel):
    """How many of a project's tasks are in each state, and the publish precondition, read in one statement."""

    counts: dict[TaskState, int]
    total: int
    terminal: int
    may_publish: bool


class DropReceipt(BaseModel):
    task_id: str
    removed: bool
    total: int


async def connection_kwargs(settings: AnnotatorSettings, logins: PoolLogins) -> dict[str, Any]:
    """The libpq parameters of one new connection, with the login ``logins`` holds at that moment (asked of the secret
    store off the event loop when it issues a new one).

    Raises:
        psycopg.OperationalError: the secret store issued no login.
    """
    kwargs: dict[str, Any] = {
        "host": settings.state_host,
        "port": settings.state_port,
        "dbname": settings.state_database,
        **await asyncio.to_thread(logins.kwargs),
        "sslmode": settings.state_sslmode,
        "application_name": "annotator",
        "connect_timeout": 10,
        # Every stamp the store reads back from the database's clock is in UTC, whatever the server's own zone; and no
        # statement runs, or waits for a lock, past its timeout.
        "options": (
            "-c TimeZone=UTC"
            f" -c statement_timeout={_milliseconds(settings.state_statement_timeout_seconds)}"
            f" -c lock_timeout={_milliseconds(settings.state_lock_timeout_seconds)}"
            f"{logins.role_option}"
        ),
    }
    if settings.state_ca_file is not None:
        kwargs["sslrootcert"] = str(settings.state_ca_file)
    return kwargs


def _milliseconds(seconds: float) -> int:
    return max(1, round(seconds * 1000))


class StatementCancelled(ServiceUnavailableError):
    """The database cancelled a request's statement at its statement or lock timeout; its transaction was rolled back."""

    problem_type = "about:blank#statement-cancelled"
    bound = Bound.DATABASE_STATEMENT


class PoolBusy(ServiceUnavailableError):
    """No connection to the annotator's database came within the pool's timeout: each is in use, or none can be made."""

    problem_type = "about:blank#database-busy"
    bound = Bound.DATABASE_POOL


def _cancelled(exc: psycopg.errors.QueryCanceled | psycopg.errors.LockNotAvailable, settings: AnnotatorSettings) -> StatementCancelled:
    """What a person reads when the database cancelled a statement: which limit, and that nothing changed."""
    if isinstance(exc, psycopg.errors.LockNotAvailable):
        return StatementCancelled(
            f"the annotator's database stopped this request after it waited {settings.state_lock_timeout_seconds:g} s for another "
            "request's change to the same item. Nothing was changed; try again."
        )
    return StatementCancelled(
        f"the annotator's database stopped this request at its {settings.state_statement_timeout_seconds:g} s limit; it may have been "
        "waiting on another request's change to the same item. Nothing was changed; try again."
    )


class SharedView(BaseModel):
    """A saved view its owner shares by its link (ADR 0022): the app's snapshot of a dataset's arrangement, set-ups and
    search, kept as the app sent it."""

    view_id: str
    owner: str
    dataset: str
    name: str
    snapshot: dict[str, Any]
    shared_at: datetime | None = None


def _shared_view(row: tuple[Any, ...]) -> SharedView:
    view_id, owner, dataset, name, snapshot, shared_at = row
    return SharedView(view_id=view_id, owner=owner, dataset=dataset, name=name, snapshot=snapshot, shared_at=shared_at)


#: What a task is read by: its document, and the version of its project's classes it is labeled by, which is the project's
#: of now while nobody has started it. And what a project is.
_TASK: Final = "t.document, t.project_id, coalesce(t.ontology_version, p.ontology_version)"
_TASKS: Final = "tasks t JOIN projects p ON p.project_id = t.project_id"
_PROJECT: Final = "document, project_id, ontology_version"
_CURRENT_VERSION: Final = "SELECT p.ontology_version FROM projects p WHERE p.project_id = %s"
#: How many versions of projects' classes a replica holds read (`AnnotatorStore._ontologies_of`).
_HELD_ONTOLOGIES: Final = 256


def _project(document: dict[str, Any]) -> AnnotationProject:
    try:
        return AnnotationProject.model_validate(document)
    except PydanticValidationError as exc:
        refuse_unreadable_ontology(exc, "project", str(document.get("project_id") or "unknown"))


def _task(document: dict[str, Any]) -> Task:
    try:
        return Task.model_validate(document)
    except PydanticValidationError as exc:
        refuse_unreadable_ontology(exc, "task", str(document.get("task_id") or "unknown"))


class StoredItem(BaseModel):
    """One item and its draft as they are stored, read into their models one at a time (:meth:`read`): a part of a
    project's items weighs what it is stored as, and its models several times that."""

    model_config = ConfigDict(frozen=True, arbitrary_types_allowed=True)

    task_id: str
    ontology: SkipValidation[LabelOntology]
    read_at: datetime
    task: bytes
    draft_format: int | None
    draft: bytes | None

    def read(self) -> tuple[Task, Draft | None]:
        """The item and its draft, as every reader sees them: a lapsed claim released, and a draft of another label format
        refused by name. Without the suggestions it was sent with, which are nobody's labels."""
        task = _task(json.loads(self.task) | {ONTOLOGY_FIELD: self.ontology})
        lapse_expired_claim(task, self.read_at)
        if self.draft is None:
            return task, None
        _require_this_format(self.task_id, self.draft_format)
        return task, Draft.model_validate_json(self.draft)


#: The most bytes of a draft one row of a part's answer holds. A connection's own buffer grows to the longest row it ever
#: received and never shrinks, and a pool's connections take turns, so a few whole drafts of some megabytes would leave
#: every one of them that large.
_PIECE_BYTES: Final = 256 * 1024


def _part(first: Literal[">", ">="]) -> sql.Composed:
    """One part of a project's items: a walk of the index `tasks_of_project` from the first, a step an item, which stops
    at the item that takes the part past its budget, so no document past that one is read. Each step finds its item before
    it joins the draft: joined first, a large project's drafts are merged from the first at every step (1.4 s a part in
    the middle of 50,000 items)."""
    step = """
        SELECT t.task_id, coalesce(t.ontology_version, (SELECT ontology_version FROM projects WHERE project_id = %(project)s)) AS version,
            convert_to((t.document - 'prediction')::text, 'UTF8') AS task,
            (d.document ->> 'format_version')::int AS draft_format, convert_to(d.document::text, 'UTF8') AS draft
        FROM (SELECT * FROM tasks WHERE project_id = %(project)s AND task_id {past} ORDER BY task_id LIMIT 1) t
        LEFT JOIN drafts d ON d.task_id = t.task_id"""
    weight = "octet_length(i.task) + coalesce(octet_length(i.draft), 0)"
    return sql.SQL(
        "WITH RECURSIVE part AS ("
        f"(SELECT i.*, {weight} AS bytes, 1 AS place FROM ({step.format(past=f'{first} %(start)s')}) i) "
        f"UNION ALL SELECT i.*, part.bytes + {weight}, part.place + 1 FROM part CROSS JOIN LATERAL ({step.format(past='> part.task_id')}) i "
        "WHERE part.bytes < %(budget)s) "
        "SELECT task_id, version, clock_timestamp(), CASE WHEN piece = 0 THEN task END, draft_format, "
        f"substring(draft FROM piece * {_PIECE_BYTES} + 1 FOR {_PIECE_BYTES}) "
        f"FROM part CROSS JOIN LATERAL generate_series(0, greatest(coalesce(octet_length(draft), 0) - 1, 0) / {_PIECE_BYTES}) piece "
        "WHERE place = 1 OR bytes <= %(budget)s ORDER BY place, piece"
    ).format()


_PART_FROM: Final = _part(">=")
_PART_PAST: Final = _part(">")


def _refuse_if_frozen(project: AnnotationProject, task: Task, event: str) -> None:
    """§5.2 rule 5: nothing escapes a published project, read off the project row this transaction holds."""
    if project.state in FROZEN_PROJECT_STATES:
        raise IllegalTransition(
            "task",
            task.state,
            event,
            message=closed_for_good(project.state),
        )


class AnnotatorStore:
    """The state store over one connection pool. Built and closed by the service's lifespan (`annotator.main`)."""

    def __init__(self, pool: AsyncConnectionPool[Any], settings: AnnotatorSettings, logins: PoolLogins) -> None:
        self._pool = pool
        self._settings = settings
        self._logins = logins
        self._ontologies: dict[tuple[str, str], LabelOntology] = {}

    @classmethod
    async def open(cls, settings: AnnotatorSettings) -> AnnotatorStore:
        """Connect, wait for the first connection, and check that the database holds this image's schema revision. A pod
        applies none of it: the release's migration Job does, before the pods roll (`annotator.state.migrate`).

        Raises:
            SchemaMismatch: The schema is behind or ahead of this image's revision, as its message says.
            psycopg.Error: The database cannot be reached.
        """
        logins = PoolLogins(settings.state_login(), pool=_POOL_NAME)
        pool: AsyncConnectionPool[Any] = watched(
            AsyncConnectionPool(
                kwargs=lambda: connection_kwargs(settings, logins),
                # Two from the start, so two requests arriving together run side by side from the first moment.
                min_size=2,
                max_size=settings.state_pool_size,
                open=False,
                connection_class=logins.async_connection_class(),
                # A connection that ended, or whose login the store dropped early, is found when it is handed out, and
                # replaced.
                check=logins.acheck_login,
                # A connection lives no longer than the login it was made with is used for new ones (`PoolLogins`).
                max_lifetime=CONNECTION_LIFETIME_SECONDS,
                name=_POOL_NAME,
            )
        )
        await pool.open(wait=True, timeout=30)
        try:
            async with pool.connection() as conn:
                await require_schema(conn)
        except BaseException:
            await pool.close()
            raise
        return cls(pool, settings, logins)

    async def close(self) -> None:
        await self._pool.close()

    async def announcements(self, listening: Callable[[], None], *, session_seconds: float = LISTEN_SECONDS) -> AsyncGenerator[str]:
        """The payloads announced on `LIVE_CHANNEL`, heard without a gap for as long as the caller reads.

        A session of its own rather than a pooled connection: it waits where a request's connection works, and would
        hold a slot requests are served from. It logs in as every new connection does (the login the secret store
        issues at that moment, the pool's base role), commits each statement by itself, so it holds no transaction open
        against the notification queue, and is replaced every ``session_seconds``, before its login ends. THE NEXT
        SESSION LISTENS BEFORE THE ONE IT REPLACES CLOSES, and the replaced one is read a moment longer
        (`_LISTEN_HANDOVER_SECONDS`), so no announcement falls between two sessions; one committed during the handover
        can arrive on both, and a listener told twice reads twice. ``listening`` is called once, when the first session
        hears the channel: an announcement committed before that was never this caller's to deliver.

        Raises:
            psycopg.Error: the database could not be reached, refused the login, or a session was lost. What was
                committed from then until the next call's ``listening`` is not delivered.
        """

        async def listen() -> AsyncConnection[Any]:
            kwargs: dict[str, Any] = await connection_kwargs(self._settings, self._logins) | _LISTEN_KEEPALIVE | {"application_name": "annotator-live"}
            conn = await self._logins.async_connection_class().connect(autocommit=True, **kwargs)
            try:
                await conn.execute(sql.SQL("LISTEN {}").format(sql.Identifier(LIVE_CHANNEL)))
            except BaseException:
                await conn.close()
                raise
            return conn

        conn = await listen()
        try:
            listening()
            while True:
                async for notification in conn.notifies(timeout=session_seconds):
                    yield notification.payload
                replaced, conn = conn, await listen()
                try:
                    async for notification in replaced.notifies(timeout=_LISTEN_HANDOVER_SECONDS):
                        yield notification.payload
                finally:
                    await replaced.close()
        finally:
            await conn.close()

    async def live_tasks(self, project_id: str, task_ids: Collection[str]) -> dict[str, tuple[Task, int]]:
        """The project's tasks among ``task_ids`` as every reader sees them, each with the revision its draft stands at
        (0 before its first save): what the changes announced of them are judged and told by."""
        async with self._transaction() as conn:
            rows = await (
                await conn.execute(
                    f"SELECT {_TASK}, clock_timestamp(), coalesce(d.revision, 0) FROM {_TASKS} LEFT JOIN drafts d ON d.task_id = t.task_id "
                    "WHERE t.project_id = %s AND t.task_id = ANY(%s)",
                    (project_id, list(task_ids)),
                )
            ).fetchall()
            tasks = await self._tasks_of(conn, rows, lapse=True)
        return {task.task_id: (task, int(row[4])) for task, row in zip(tasks, rows, strict=True)}

    # ---------------------------------------------------------------------------------------------
    # A project's classes, each version stored once
    # ---------------------------------------------------------------------------------------------

    async def _ontologies_of(self, conn: Connection, named: Iterable[tuple[str, str]]) -> dict[tuple[str, str], Any]:
        """Each version of a project's classes ``named`` (project, version), read from the database the first time and then
        held: a version is named by its content, so what is held is never out of date, and every task of it shares the one
        object, which nobody changes. One this image cannot read is answered as it is stored, for the model that holds it
        to refuse by name."""
        asked = set(named)
        found: dict[tuple[str, str], Any] = {}
        for key in asked:
            if (ontology := self._ontologies.pop(key, None)) is not None:
                # Back at the end: the one unread the longest goes first.
                found[key] = self._ontologies[key] = ontology
        if missing := sorted(asked - found.keys()):
            rows = await (
                await conn.execute(
                    "SELECT o.project_id, o.version, o.document FROM ontologies o "
                    "JOIN unnest(%s::text[], %s::text[]) AS asked (project_id, version) USING (project_id, version)",
                    ([project_id for project_id, _version in missing], [version for _project_id, version in missing]),
                )
            ).fetchall()
            for project_id, version, document in rows:
                key = (str(project_id), str(version))
                try:
                    found[key] = self._ontologies[key] = LabelOntology.model_validate(document)
                except PydanticValidationError:
                    found[key] = document
            while len(self._ontologies) > _HELD_ONTOLOGIES:
                del self._ontologies[next(iter(self._ontologies))]
        return found

    async def _tasks_of(self, conn: Connection, rows: Sequence[tuple[Any, ...]], *, lapse: bool) -> list[Task]:
        """The task of each row that begins with `_TASK`, with its classes; with ``lapse``, a claim past its lease on the
        clock that follows them is released."""
        ontologies = await self._ontologies_of(conn, ((row[1], row[2]) for row in rows))
        tasks = []
        for row in rows:
            task = _task(row[0] | {ONTOLOGY_FIELD: ontologies[row[1], row[2]]})
            if lapse:
                lapse_expired_claim(task, row[3])
            tasks.append(task)
        return tasks

    async def _projects_of(self, conn: Connection, rows: Sequence[tuple[Any, ...]]) -> list[AnnotationProject]:
        """The project of each row of `_PROJECT`, with its classes."""
        ontologies = await self._ontologies_of(conn, ((row[1], row[2]) for row in rows))
        return [_project(row[0] | {ONTOLOGY_FIELD: ontologies[row[1], row[2]]}) for row in rows]

    @asynccontextmanager
    async def _transaction(self) -> AsyncGenerator[Connection]:
        async with self._connection() as conn:
            yield conn

    @asynccontextmanager
    async def _connection(self) -> AsyncGenerator[Connection]:
        """One connection in one transaction; a statement the database cancelled at a timeout is the request's
        `StatementCancelled`, its transaction rolled back."""
        try:
            async with atransaction(self._pool) as conn:
                yield conn
        except PoolTimeout as exc:
            raise PoolBusy(
                "no connection to the annotator's database came in time, so this step was not done; try again shortly.", headers={"Retry-After": "5"}
            ) from exc
        except (psycopg.errors.QueryCanceled, psycopg.errors.LockNotAvailable) as exc:
            raise _cancelled(exc, self._settings) from exc

    # ---------------------------------------------------------------------------------------------
    # Projects
    # ---------------------------------------------------------------------------------------------

    async def _lock_fenced(self, conn: Connection, project_id: str, fence: PublishFence) -> AnnotationProject:
        """Lock the project for a publish run's write, only while the run's fence holds, compared in the statement that
        locks the row: the project is `publishing` the fence's publish and, for a leased run, its owner holds a lease
        that has not lapsed on the database's clock.

        Raises:
            PublishFenced: The fence does not hold.
        """
        row = await (
            await conn.execute(
                f"SELECT {_PROJECT} FROM projects WHERE project_id = %s AND state = 'publishing' AND document->>'pending_publish_id' IS NOT DISTINCT FROM %s "
                "AND (%s::text IS NULL OR (publish_owner = %s AND publish_lease_until > clock_timestamp())) FOR NO KEY UPDATE",
                (project_id, fence.publish_id, fence.owner, fence.owner),
            )
        ).fetchone()
        if row is None:
            raise PublishFenced(f"project {project_id} is not publishing {fence.publish_id} under {fence.owner or 'any run'} any more")
        return (await self._projects_of(conn, [row]))[0]

    async def _lock_project(self, conn: Connection, project_id: str, *, write: bool) -> AnnotationProject:
        query = (
            f"SELECT {_PROJECT} FROM projects WHERE project_id = %s FOR NO KEY UPDATE"
            if write
            else f"SELECT {_PROJECT} FROM projects WHERE project_id = %s FOR SHARE"
        )
        row = await (await conn.execute(query, (project_id,))).fetchone()
        if row is None:
            raise IllegalTransition("project", "absent", "any", message=f"annotation project {project_id} does not exist")
        return (await self._projects_of(conn, [row]))[0]

    @staticmethod
    async def _write_project(conn: Connection, project: AnnotationProject) -> None:
        now = await _clock(conn)
        project.updated_at = now
        document = _project_document(project)
        # A publish lease means something only while the project is publishing: leaving that state ends it, so a retried
        # publish is claimable at once whatever the previous run is still doing on its way out.
        await conn.execute(
            "UPDATE projects SET state = %s, document = %s, "
            "publish_owner = CASE WHEN %s = 'publishing' THEN publish_owner END, "
            "publish_lease_until = CASE WHEN %s = 'publishing' THEN publish_lease_until END, "
            "publish_attempts = CASE WHEN %s = 'publishing' THEN publish_attempts ELSE 0 END "
            "WHERE project_id = %s",
            (str(project.state), _stored("the project", document), *([str(project.state)] * 3), project.project_id),
        )

    @staticmethod
    async def _with_counts(conn: Connection, projects: list[AnnotationProject]) -> list[AnnotationProject]:
        ids = [p.project_id for p in projects]
        rows = await (await conn.execute("SELECT project_id, state, count(*) FROM task_states WHERE project_id = ANY(%s) GROUP BY 1, 2", (ids,))).fetchall()
        for project in projects:
            project.counts = dict.fromkeys(TaskState, 0)
        by_id = {p.project_id: p for p in projects}
        for project_id, state, count in rows:
            by_id[project_id].counts[TaskState(state)] = int(count)
        return projects

    async def create_project(self, project: AnnotationProject) -> AnnotationProject:
        """Store a new project, stamped with its creation on the database's clock (the column and the document hold the
        one value). Its id is minted per create, so a second create is a second project."""
        async with self._transaction() as conn:
            project.created_at = project.updated_at = await _clock(conn)
            # One statement, since the project and the first version of its classes each name the other.
            await conn.execute(
                "WITH classes AS (SELECT %(ontology)s::jsonb AS document), made AS ("
                "INSERT INTO projects (project_id, tenant, state, created_at, ontology_version, document) "
                "SELECT %(project)s, %(tenant)s, %(state)s, %(at)s, annotator_ontology_version(classes.document), %(document)s FROM classes) "
                "INSERT INTO ontologies (project_id, version, document) SELECT %(project)s, annotator_ontology_version(document), document FROM classes",
                {
                    "project": project.project_id,
                    "tenant": project.tenant,
                    "state": str(project.state),
                    "at": project.created_at,
                    "document": _stored("the project", _project_document(project)),
                    "ontology": _stored("the project's classes", project.ontology.model_dump(mode="json")),
                },
            )
            return (await self._with_counts(conn, [project]))[0]

    async def get_project(self, project_id: str) -> AnnotationProject | None:
        async with self._transaction() as conn:
            row = await (await conn.execute(f"SELECT {_PROJECT} FROM projects WHERE project_id = %s", (project_id,))).fetchone()
            if row is None:
                return None
            return (await self._with_counts(conn, await self._projects_of(conn, [row])))[0]

    async def list_projects(self, tenant: str) -> list[AnnotationProject]:
        """An organisation's projects, oldest first."""
        async with self._transaction() as conn:
            rows = await (await conn.execute(f"SELECT {_PROJECT} FROM projects WHERE tenant = %s ORDER BY created_at, project_id", (tenant,))).fetchall()
            return await self._with_counts(conn, await self._projects_of(conn, rows))

    async def projects_among(self, project_ids: Collection[str] | None) -> list[AnnotationProject]:
        """The projects named, oldest first, those the store does not hold left out; every project with ``None``. One
        read by primary key, their counts in one more."""
        async with self._transaction() as conn:
            if project_ids is None:
                cursor = await conn.execute(f"SELECT {_PROJECT} FROM projects ORDER BY created_at, project_id")
            else:
                cursor = await conn.execute(
                    f"SELECT {_PROJECT} FROM projects WHERE project_id = ANY(%s) ORDER BY created_at, project_id", (sorted(set(project_ids)),)
                )
            rows = await cursor.fetchall()
            return await self._with_counts(conn, await self._projects_of(conn, rows))

    async def waiting_among(
        self, reader: str, *, labels: Collection[str] | None, reviews: Collection[str] | None, publishes: Collection[str] | None
    ) -> tuple[list[ProjectWaiting], list[UnfinishedPublish]]:
        """What waits for ``reader`` in the projects they may label in, review in and publish (each None: every project)."""
        async with self._connection() as conn:
            await conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            return await waiting_among(conn, reader, labels=labels, reviews=reviews, publishes=publishes)

    # ---------------------------------------------------------------------------------------------
    # The publish lease
    # ---------------------------------------------------------------------------------------------

    async def claim_publishes(
        self, owner: str, lease_seconds: int, *, project_id: str | None = None, limit: int = 1, holding: Collection[str] = ()
    ) -> dict[str, int]:
        """Claim the publish lease of publishing projects no live run holds, for ``owner``, until ``lease_seconds`` past
        the database's clock; answer the ids claimed, each with how many claims it has had since a batch was last written.
        Named, it claims that one project or none; otherwise up to ``limit``,
        skipping rows another claim holds this moment, so replicas sweeping together never claim one project twice.
        ``holding`` are the projects the claimant still has a run of, which it never claims: a run on its way out would
        renew and release the new lease under the same owner."""
        if limit < 1:
            return {}
        async with self._transaction() as conn:
            rows = await (
                await conn.execute(
                    "UPDATE projects SET publish_owner = %s, publish_lease_until = clock_timestamp() + make_interval(secs => %s), "
                    "publish_attempts = publish_attempts + 1 "
                    "WHERE project_id IN ("
                    "  SELECT project_id FROM projects"
                    "  WHERE state = 'publishing' AND (publish_lease_until IS NULL OR publish_lease_until <= clock_timestamp())"
                    "    AND (%s::text IS NULL OR project_id = %s) AND NOT (project_id = ANY(%s))"
                    "  ORDER BY publish_lease_until NULLS FIRST, project_id LIMIT %s FOR UPDATE SKIP LOCKED"
                    ") RETURNING project_id, publish_attempts",
                    (owner, lease_seconds, project_id, project_id, list(holding), limit),
                )
            ).fetchall()
            return {str(claimed): int(attempts) for claimed, attempts in sorted(rows)}

    async def renew_publish(self, project_id: str, owner: str, lease_seconds: int) -> bool:
        """Extend ``owner``'s lease on the project's publish; `False` when it holds none (it lapsed and another run claimed
        it, or the publish ended)."""
        async with self._transaction() as conn:
            row = await (
                await conn.execute(
                    "UPDATE projects SET publish_lease_until = clock_timestamp() + make_interval(secs => %s) "
                    "WHERE project_id = %s AND state = 'publishing' AND publish_owner = %s RETURNING project_id",
                    (lease_seconds, project_id, owner),
                )
            ).fetchone()
            return row is not None

    async def release_publish(self, project_id: str, owner: str, *, uncounted: bool = False) -> None:
        """Give up ``owner``'s lease, if it still holds it, so another run may claim the project at once; ``uncounted``
        where the run was stopped and did not fail, whose claim then counts for nothing."""
        async with self._transaction() as conn:
            await conn.execute(
                "UPDATE projects SET publish_owner = NULL, publish_lease_until = NULL, publish_attempts = greatest(0, publish_attempts - %s) "
                "WHERE project_id = %s AND publish_owner = %s",
                (int(uncounted), project_id, owner),
            )

    async def _update_project(
        self, project_id: str, change: Callable[[Connection, AnnotationProject], Any], *, fence: PublishFence | None = None
    ) -> AnnotationProject:
        """Lock the project for writing (only while ``fence`` holds, when given), apply ``change`` (which may refuse), write
        it, and answer it with its counts."""
        async with self._transaction() as conn:
            project = await (self._lock_project(conn, project_id, write=True) if fence is None else self._lock_fenced(conn, project_id, fence))
            await change(conn, project)
            await self._write_project(conn, project)
            return (await self._with_counts(conn, [project]))[0]

    async def fire_project(
        self,
        project_id: str,
        *,
        event: str,
        actor: str | None,
        target_namespace: str | None = None,
        error: str | None = None,
        fence: PublishFence | None = None,
    ) -> AnnotationProject:
        """Apply one edge of `PROJECT_EDGES`.

        `publish` carries the precondition the table cannot express: every task terminal (§5.1), read from the task rows
        while this transaction holds the project, so no task can move between the read and the transition. It mints the
        publish token and instant once and pins the target namespace with them: the published table's id derives from
        the token, so a retry finds the table it already created rather than making a second one, and a retry naming
        another namespace is refused.
        """

        async def change(conn: Connection, project: AnnotationProject) -> None:
            target, _permission = project_transition(project.state, event)
            if event == "publish":
                index = await _task_index(conn, project_id)
                if not index.total:
                    raise IllegalTransition("project", project.state, "publish (no tasks)")
                if not index.may_publish:
                    raise IllegalTransition("project", project.state, "publish (tasks are not all terminal)")
                requested = target_namespace or project.pending_target_namespace
                if not requested:
                    raise IllegalTransition("project", project.state, "publish (no target namespace)")
                if project.pending_publish_id is None:
                    project.pending_publish_id = new_id()
                    project.pending_publish_at = await _clock(conn)
                    project.pending_target_namespace = requested
                    project.pending_writes = None
                elif project.pending_target_namespace and requested != project.pending_target_namespace:
                    raise IllegalTransition(
                        "project",
                        project.state,
                        f"publish (the pending publish targets {project.pending_target_namespace!r}, not {requested!r}: abandon the pending publish "
                        "to publish where the deployment publishes now)",
                    )
                # Re-stated per attempt: the record names the person whose action produced the publish that succeeded.
                project.pending_publish_by = actor or project.pending_publish_by
                project.publish_error = None
                project.publish_progress = project.publish_progress_at = None
            elif event == "publish_failed":
                # `publish_progress` is kept: it names the step that was running when the attempt died.
                project.publish_error = error or "publish failed"
            elif event == "publish_succeeded":
                project.publish_progress = project.publish_progress_at = None
                project.pending_writes = None
            elif event == "abandon_publish":
                writes = project.pending_writes
                if project.pending_publish_id is not None and writes is not None:
                    written = writes.written
                    project.abandoned_publishes.append(
                        AbandonedPublish(
                            publish_id=project.pending_publish_id,
                            table_id=writes.table_id,
                            version=written[-1].version if written else None,
                            batches_written=len(written),
                            batches=writes.batches,
                            abandoned_at=await _clock(conn),
                            abandoned_by=actor or "system",
                        )
                    )
                project.pending_publish_id = project.pending_publish_at = project.pending_target_namespace = None
                project.pending_writes = None
                project.publish_error = project.publish_progress = project.publish_progress_at = None
            if event == "open":
                await _items_changed(conn, project, "Labeling was opened again")
            if project.state is not target:
                project.state = target
                # What may be done with every item changes with it, so an open page reads the project and its items again.
                await _announce(conn, "items", project_id)

        return await self._update_project(project_id, change, fence=fence)

    async def set_ontology(self, project_id: str, ontology: LabelOntology) -> tuple[AnnotationProject, int]:
        """Replace the ontology while the project still takes work. An item sent and not started yet takes it too, and its
        suggestions lose a class the ontology no longer lets them carry; one someone has started keeps the version it was
        started with. No item is written for it, since one nobody has started names no version of its own
        (`tasks.ontology_version`). The project, and how many suggestions lost their class.

        Raises:
            IllegalTransition: The project no longer takes work.
            ConflictError: ``ontology`` leaves items nobody has started that its classes cannot mark and those it replaces
                could; nothing is written. Items neither could mark hold no change back, so a class's words can be put
                right beside them.
        """

        unlabelled = 0

        async def change(conn: Connection, project: AnnotationProject) -> None:
            nonlocal unlabelled
            if project.state not in PROJECT_SEND_STATES:
                raise IllegalTransition(
                    "project",
                    project.state,
                    "set_ontology",
                    message=f"this project {PROJECT_STATE_WORDS[project.state]}: its labels change while it is a draft or open for labeling",
                )
            already = unmarked_kinds(project.ontology)
            left = [kind for kind in unmarked_kinds(ontology) if kind not in already]
            if (refused := unmarkable(ontology, await _unstarted_of(conn, project_id, left))) is not None:
                raise ConflictError(f"the labels were not changed, because of items nobody has started yet: {refused}")
            project.ontology = ontology
            unlabelled = await _unlabel_suggestions(conn, project_id, ontology)
            version = await _keep_ontology(conn, project_id, ontology)
            await conn.execute("UPDATE projects SET ontology_version = %s WHERE project_id = %s", (version, project_id))
            await _announce(conn, "items", project_id)

        return await self._update_project(project_id, change), unlabelled

    async def update_settings(self, project_id: str, settings: ProjectSettings, *, actor: str) -> AnnotationProject:
        """Change the settings ``settings`` names, each when the project still lets it change:

        - title, description and instructions until a publish starts (`FROZEN_PROJECT_STATES`);
        - whether review is required and how long a claim lasts while the project takes work (`PROJECT_SEND_STATES`),
          taken by every item nobody has started as the ontology is (`set_ontology`), and kept by the rest, which
          captured theirs at send;
        - the consensus only while the project holds no item: each sent item was made into that many replicas, so a
          changed count would leave groups with too many or too few.

        A change of any part of the automatic acceptance (ADR 0031) is stamped with ``actor`` and the database's clock on
        the project; naming a part as it is changes nothing.
        """
        named = settings.model_dump(exclude_unset=True, exclude_none=True)
        auto = named.pop("auto_accept", {})

        async def change(conn: Connection, project: AnnotationProject) -> None:
            if project.state in FROZEN_PROJECT_STATES:
                raise IllegalTransition(
                    "project",
                    project.state,
                    "update_settings",
                    message=f"this project {PROJECT_STATE_WORDS[project.state]}: its settings are fixed once a publish starts",
                )
            captured = {key: named[key] for key in ("review_required", "lease_seconds") if key in named}
            if captured and project.state not in PROJECT_SEND_STATES:
                raise IllegalTransition(
                    "project",
                    project.state,
                    "update_settings",
                    message=f"this project {PROJECT_STATE_WORDS[project.state]}: review and claim settings change while it is a draft or open for labeling",
                )
            if named.get("consensus_n", project.consensus_n) != project.consensus_n:
                # Items, not tasks: on a consensus project each sent item is its replicas, one group.
                held = await (
                    await conn.execute("SELECT count(DISTINCT coalesce(replica_of, task_id)) FROM tasks WHERE project_id = %s", (project_id,))
                ).fetchone()
                items = int(held[0]) if held else 0
                if items > 0:
                    replicas = "1 replica" if project.consensus_n == 1 else f"{project.consensus_n} replicas"
                    raise IllegalTransition(
                        "project",
                        project.state,
                        "update_settings",
                        message=f"this project holds {items} item{'' if items == 1 else 's'}, each sent as {replicas}: the consensus is fixed once items are sent",
                    )
            for key, value in named.items():
                setattr(project, key, value)
            if auto != project.auto_accept.model_dump(include=set(auto)):
                project.auto_accept = project.auto_accept.model_copy(update={**auto, "set_by": actor, "set_at": await _clock(conn)})
            if captured:
                await _update_unstarted(conn, project_id, captured)

        return await self._update_project(project_id, change)

    async def issue_proposals(self, task_id: str, proposals: list[issued.IssuedProposal]) -> None:
        """Record the proposals a model answered on the item, under the ids the workbench gave them: what a save may
        bring as a model's rows (`annotator.projects.issued`). An issue no save brought within a day is dropped."""
        async with self._transaction() as conn:
            await conn.execute(
                "DELETE FROM issued_proposals i WHERE issued_at < now() - interval '1 day' "
                "AND NOT EXISTS (SELECT 1 FROM model_proposals m WHERE m.task_id = i.task_id AND m.shape_id = i.proposal_id)"
            )
            async with conn.cursor() as cur:
                await cur.executemany(
                    "INSERT INTO issued_proposals (task_id, proposal_id, answer_id, issued_at, document) VALUES (%s, %s, %s, now(), %s) ON CONFLICT DO NOTHING",
                    [(task_id, p.proposal_id, p.answer_id, Jsonb(p.model_dump(mode="json"))) for p in proposals],
                )

    async def model_outcomes(self, project_id: str) -> ModelOutcomes:
        """What became of the project's model proposals and of the checks of its automatic acceptances, per model version."""
        async with self._transaction() as conn:
            return await model_outcomes(conn, project_id)

    async def adjudicate(self, project_id: str, *, group: str, task_id: str | None, actor: str) -> AnnotationProject:
        """Record, or with no ``task_id`` clear, the manager's canonical pick for one replica group (a pick, never a blend).

        Refused once provenance is frozen with a publish. The target must be the group's own replica (`{group}-r{k}`, the
        exact sibling shape: a prefix check would admit `g1-r1-r2` as a member of `g1`), in this project and accepted.
        Clearing exists because a pick has no other exit: the publish refuses a stale pick, so a wrong one would wedge it.
        """

        async def change(conn: Connection, project: AnnotationProject) -> None:
            if project.state in FROZEN_PROJECT_STATES:
                raise IllegalTransition("project", project.state, "adjudicate", message=closed_for_good(project.state))
            if not task_id:
                project.adjudications.pop(group, None)
                return
            if not _is_replica_of(task_id, group):
                raise IllegalTransition("project", project.state, f"adjudicate ({task_id} is not a replica of group {group})")
            members = await (await conn.execute("SELECT state FROM task_states WHERE project_id = %s AND task_id = %s", (project_id, task_id))).fetchone()
            if members is None:
                raise IllegalTransition("project", project.state, f"adjudicate ({task_id} is not in this project)")
            if TaskState(members[0]) is not TaskState.ACCEPTED:
                raise IllegalTransition("project", project.state, f"adjudicate ({task_id} is {members[0]}, not accepted — only accepted work can be canonical)")
            project.adjudications[group] = Adjudication(task_id=task_id, by=actor, at=await _clock(conn))

        return await self._update_project(project_id, change)

    async def record_publish(self, project_id: str, fence: PublishFence, record: PublishRecord) -> PublishRecord:
        """Write the publish record, once (§4.1), under the run's fence: a second call answers the first, so a resumed
        publish never records a second, contradictory provenance.

        Raises:
            PublishFenced: The run's fence does not hold.
        """
        stored: list[PublishRecord] = []

        async def change(_conn: Connection, project: AnnotationProject) -> None:
            if project.published is None:
                project.published = record
            stored.append(project.published)

        await self._update_project(project_id, change, fence=fence)
        return stored[0]

    async def plan_publish(self, project_id: str, fence: PublishFence, writes: PublishWrites) -> PublishWrites:
        """The batches of the run's publish: those first planned, kept from its first run, or ``writes`` when none were,
        recorded now. Every later run writes the batches planned here, whatever it would cut now.

        Raises:
            PublishFenced: The run's fence does not hold.
        """
        kept: list[PublishWrites] = []

        async def change(_conn: Connection, project: AnnotationProject) -> None:
            if project.pending_writes is None:
                project.pending_writes = writes
            kept.append(project.pending_writes)

        await self._update_project(project_id, change, fence=fence)
        return kept[0]

    async def intend_batch(self, project_id: str, fence: PublishFence, index: int, digest: str) -> tuple[PublishBatch, float]:
        """Record that batch ``index`` is about to be sent with a body of ``digest``, before it is: its digest and the
        instant are set the first time only. Answers the batch as first recorded, whose digest a resend under its key must
        match, and how many seconds ago it was first sent, on the database's clock.

        Raises:
            PublishFenced: The run's fence does not hold.
            IllegalTransition: The publish planned no such batch.
        """
        kept: list[tuple[PublishBatch, float]] = []

        async def change(conn: Connection, project: AnnotationProject) -> None:
            writes = project.pending_writes
            batch = next((b for b in writes.planned if b.index == index), None) if writes else None
            if batch is None:
                raise IllegalTransition("project", project.state, f"send batch {index} of publish {fence.publish_id} (it is not one the publish planned)")
            now = await _clock(conn)
            if batch.first_sent_at is None:
                batch.digest, batch.first_sent_at = digest, now
            kept.append((batch.model_copy(), (now - batch.first_sent_at).total_seconds()))

        await self._update_project(project_id, change, fence=fence)
        return kept[0]

    async def record_batch(self, project_id: str, fence: PublishFence, index: int, version: int) -> None:
        """Record the version batch ``index`` committed: the next run starts after it, and the claims before it no longer
        count (`claim_publishes`).

        Raises:
            PublishFenced: The run's fence does not hold.
        """

        async def change(conn: Connection, project: AnnotationProject) -> None:
            for batch in project.pending_writes.planned if project.pending_writes else []:
                if batch.index == index:
                    batch.version = version
            await conn.execute("UPDATE projects SET publish_attempts = 0 WHERE project_id = %s", (project_id,))

        await self._update_project(project_id, change, fence=fence)

    async def record_lineage(self, project_id: str, fence: PublishFence, lineage: PublishLineage) -> None:
        """Keep what the lakehouse's lineage answered of the recorded publish.

        Raises:
            PublishFenced: The run's fence does not hold.
        """

        async def change(_conn: Connection, project: AnnotationProject) -> None:
            if project.published is not None and project.published.publish_id == fence.publish_id:
                project.published.lineage = lineage

        await self._update_project(project_id, change, fence=fence)

    async def note_progress(self, project_id: str, fence: PublishFence, step: str) -> None:
        """Record the publish's current step, under the run's fence: a note from a run that no longer drives the publish
        must not scribble on it.

        Raises:
            PublishFenced: The run's fence does not hold.
        """

        async def change(conn: Connection, project: AnnotationProject) -> None:
            project.publish_progress, project.publish_progress_at = step, await _clock(conn)

        await self._update_project(project_id, change, fence=fence)

    # ---------------------------------------------------------------------------------------------
    # Export targets and exports (ADR 0039)
    # ---------------------------------------------------------------------------------------------

    async def add_export_target(self, project_id: str, target: ExportTarget) -> AnnotationProject:
        """Name one more place the project's labels may be exported to, stamped with the database's clock.

        Raises:
            IllegalTransition: The project names as many targets as it may, or this kind and location already.
        """

        async def change(conn: Connection, project: AnnotationProject) -> None:
            if any(t.kind == target.kind and t.location == target.location for t in project.export_targets):
                raise IllegalTransition(
                    "project", project.state, "add export target", message=f"the project already names a {target.kind} target at {target.location}"
                )
            if len(project.export_targets) >= MAX_EXPORT_TARGETS:
                raise IllegalTransition("project", project.state, "add export target", message=f"a project names at most {MAX_EXPORT_TARGETS} export targets")
            target.added_at = await _clock(conn)
            project.export_targets.append(target)

        return await self._update_project(project_id, change)

    async def remove_export_target(self, project_id: str, target_id: str) -> AnnotationProject:
        """Stop naming a target; the exports made to it stay on the record, and what they wrote stays in the store.

        Raises:
            NotFoundError: The project names no such target.
        """

        async def change(_conn: Connection, project: AnnotationProject) -> None:
            kept = [t for t in project.export_targets if t.target_id != target_id]
            if len(kept) == len(project.export_targets):
                raise NotFoundError(f"project {project_id} names no export target {target_id}")
            project.export_targets = kept

        return await self._update_project(project_id, change)

    async def begin_export(self, project_id: str, *, target_id: str, export_id: str, uri: str, started_by: str) -> ProjectExport:
        """Record a new export to the project's target ``target_id``, writing at ``uri``, for a run to claim, its instant
        the database's clock. Past :data:`MAX_EXPORTS_KEPT`, the oldest that ended leave the record; what they wrote stays
        in the store.

        Raises:
            IllegalTransition: The project is in a state no export is taken from, its items are not all terminal, or it
                names no such target.
        """
        async with self._transaction() as conn:
            # For writing, though the project is not written: no item of it is reopened, and no other export begun, between
            # what is judged here and the row.
            project = await self._lock_project(conn, project_id, write=True)
            index = await _refuse_unexportable(conn, project)
            target = next((t for t in project.export_targets if t.target_id == target_id), None)
            if target is None:
                raise IllegalTransition("project", project.state, "export", message=TARGET_GONE)
            await _refuse_second_export(conn, project, target.kind, target.location)
            export = ProjectExport(
                export_id=export_id,
                target_id=target_id,
                kind=target.kind,
                location=target.location,
                uri=uri,
                exported_at=await _clock(conn),
                started_by=started_by,
                items=index.total,
            )
            await conn.execute(
                "DELETE FROM exports WHERE export_id IN (SELECT export_id FROM exports WHERE project_id = %(project)s AND state <> 'writing' "
                "ORDER BY exported_at, export_id LIMIT greatest(0, (SELECT count(*) FROM exports WHERE project_id = %(project)s) - %(kept)s + 1))",
                {"project": project_id, "kept": MAX_EXPORTS_KEPT},
            )
            held = await (await conn.execute("SELECT count(*) FROM exports WHERE project_id = %s", (project_id,))).fetchone()
            if held is not None and held[0] >= MAX_EXPORTS_KEPT:
                raise IllegalTransition(
                    "project",
                    project.state,
                    "export",
                    message=f"{MAX_EXPORTS_KEPT} exports of this project are being written now. Wait until one ends, then export again.",
                )
            await conn.execute(
                "INSERT INTO exports (export_id, project_id, state, exported_at, document) VALUES (%s, %s, %s, %s, %s)",
                (export_id, project_id, str(export.state), export.exported_at, _stored("the export", export.model_dump(mode="json"))),
            )
            await _announce(conn, "items", project_id)
            return export

    async def exports_of(self, project_id: str, *, last: int = MAX_EXPORTS_KEPT) -> list[ProjectExport]:
        """The project's ``last`` exports, oldest first."""
        async with self._transaction() as conn:
            rows = await (
                await conn.execute("SELECT document FROM exports WHERE project_id = %s ORDER BY exported_at DESC, export_id DESC LIMIT %s", (project_id, last))
            ).fetchall()
        return [ProjectExport.model_validate(document) for (document,) in reversed(rows)]

    async def get_export(self, export_id: str) -> ProjectExport | None:
        async with self._transaction() as conn:
            row = await (await conn.execute("SELECT document FROM exports WHERE export_id = %s", (export_id,))).fetchone()
        return None if row is None else ProjectExport.model_validate(row[0])

    async def resume_export(self, project_id: str, export_id: str, resumed_by: str) -> ProjectExport:
        """Have a failed export written on from where it stopped, for ``resumed_by``, its claims counted anew.

        Raises:
            NotFoundError: The project keeps no such export.
            IllegalTransition: It did not fail, or it may not go on, or the project is no longer one an export is
                taken from, or another export is being written to the same place (`begin_export`).
        """
        async with self._transaction() as conn:
            project = await self._lock_project(conn, project_id, write=True)
            row = await (
                await conn.execute("SELECT document FROM exports WHERE export_id = %s AND project_id = %s FOR NO KEY UPDATE", (export_id, project_id))
            ).fetchone()
            if row is None:
                raise NotFoundError(EXPORT_GONE)
            export = ProjectExport.model_validate(row[0])
            if export.state is not ExportState.FAILED:
                how = "was written to its end already" if export.state is ExportState.WRITTEN else "is being written now"
                raise IllegalTransition("export", export.state, "resume", message=f"This export {how}.")
            if not export.resumable:
                raise IllegalTransition("export", export.state, "resume", message=export.error or EXPORT_GONE)
            await _refuse_unexportable(conn, project)
            await _refuse_second_export(conn, project, export.kind, export.location)
            export.state, export.error, export.finished_at, export.resumed_by = ExportState.WRITING, None, None, resumed_by
            await _write_export(conn, export)
            await _announce(conn, "items", project_id)
            await conn.execute("UPDATE exports SET attempts = 0 WHERE export_id = %s", (export_id,))
            return export

    async def claim_exports(
        self, owner: str, lease_seconds: int, *, export_id: str | None = None, limit: int = 1, holding: Collection[str] = ()
    ) -> dict[str, ClaimedExport]:
        """Claim the exports no live run writes, as `claim_publishes` claims publishes, oldest first."""
        if limit < 1:
            return {}
        async with self._transaction() as conn:
            rows = await (
                await conn.execute(
                    "UPDATE exports SET owner = %s, lease_until = clock_timestamp() + make_interval(secs => %s), attempts = attempts + 1 "
                    "WHERE export_id IN ("
                    "  SELECT export_id FROM exports WHERE state = 'writing' AND (lease_until IS NULL OR lease_until <= clock_timestamp())"
                    "    AND (%s::text IS NULL OR export_id = %s) AND NOT (export_id = ANY(%s))"
                    "  ORDER BY exported_at, export_id LIMIT %s FOR UPDATE SKIP LOCKED"
                    ") RETURNING export_id, project_id, attempts",
                    (owner, lease_seconds, export_id, export_id, list(holding), limit),
                )
            ).fetchall()
            return {str(claimed): ClaimedExport(project_id=project_id, attempts=attempts) for claimed, project_id, attempts in sorted(rows)}

    async def renew_export(self, export_id: str, owner: str, lease_seconds: int) -> bool:
        """Extend ``owner``'s lease on the export; `False` when it holds none any more."""
        async with self._transaction() as conn:
            row = await (
                await conn.execute(
                    "UPDATE exports SET lease_until = clock_timestamp() + make_interval(secs => %s) WHERE export_id = %s AND owner = %s RETURNING export_id",
                    (lease_seconds, export_id, owner),
                )
            ).fetchone()
            return row is not None

    async def release_export(self, export_id: str, owner: str, *, uncounted: bool = False) -> None:
        """Give up ``owner``'s lease on the export, as `release_publish` does a publish's."""
        async with self._transaction() as conn:
            await conn.execute(
                "UPDATE exports SET owner = NULL, lease_until = NULL, attempts = greatest(0, attempts - %s) WHERE export_id = %s AND owner = %s",
                (int(uncounted), export_id, owner),
            )

    async def change_export(self, export_id: str, owner: str, change: Callable[[ProjectExport, datetime], None], *, wrote: bool = False) -> ProjectExport:
        """Apply ``change`` to the export while ``owner`` holds it, and answer it as changed. Its own row alone is locked,
        so a run never waits for the project nor holds anyone up in it. ``wrote`` where a batch was written: the claims
        before it no longer count.

        Raises:
            ExportFenced: ``owner`` does not hold the export's lease any more, or the export ended.
        """
        async with self._transaction() as conn:
            row = await (
                await conn.execute(
                    "SELECT document, clock_timestamp(), project_id FROM exports WHERE export_id = %s AND owner = %s AND lease_until > clock_timestamp() FOR NO KEY UPDATE",
                    (export_id, owner),
                )
            ).fetchone()
            if row is None:
                raise ExportFenced(f"export {export_id} is not held by this run any more")
            document, now, export_of = row
            export = ProjectExport.model_validate(document)
            change(export, now)
            await _write_export(conn, export)
            if export.state is not ExportState.WRITING:
                await _announce(conn, "items", export_of)
            if wrote:
                await conn.execute("UPDATE exports SET attempts = 0 WHERE export_id = %s", (export_id,))
            return export

    # ---------------------------------------------------------------------------------------------
    # Sending and dropping tasks
    # ---------------------------------------------------------------------------------------------

    async def send_tasks(self, project_id: str, tasks: Iterable[Task], *, cap: int | None = None, default_tables: Collection[str] = ()) -> list[str]:
        """Add tasks to the project in one transaction, and answer the ids this call created.

        **What a task captures from its project is decided here, from the project row this transaction holds**, never
        from a copy the caller read earlier: its `review_required` and `lease_seconds` are
        stamped from that row, and its classes are the project's until someone starts it. An item none of those classes
        can mark refuses the send, its predictions are judged against them, and on a project with consensus N an item sent
        as one task (no `replica_of`) is made into its N replicas `{id}-r{k}` here. The row is held `FOR SHARE`, which conflicts with
        the `FOR NO KEY UPDATE` every settings and ontology change takes (`_update_project`), so none of them can commit
        between this read and this write: a send and a settings change are ordered, and the send's tasks carry the
        settings of the one it comes after. A task already a replica is written as it is (a caller that names its own
        groups). ``cap`` bounds the tasks one send makes, replicas included, counted against the consensus read here.

        Idempotent on the task id and on the row: a task already in this project, or one of a row (and replica) the
        project already holds, is left out and the one there left as it is (a re-send must not reset a claim somebody
        holds, nor make a second item of one row; the unique index `tasks_one_item_per_table_row`). A row is a unit of one
        table of a dataset, and an item that records no table is a row of its dataset's default search's, which
        ``default_tables`` names among the tables of the items sent. One that belongs to ANOTHER project, or a replica of a consensus group another project holds,
        refuses the whole send and nothing is written.

        Rows are written in key order, groups then tasks, each sorted by id: two sends naming overlapping ids in
        different orders then wait on one another rather than deadlock.
        """
        async with self._transaction() as conn:
            project = await self._lock_project(conn, project_id, write=False)
            if project.state not in PROJECT_SEND_STATES:
                raise IllegalTransition("project", project.state, "send")
            ordered = sorted(_captured(project, list(tasks)), key=lambda t: t.task_id)
            if cap is not None and len(ordered) > cap:
                raise ConflictError(f"this send makes {len(ordered)} tasks (consensus_n={project.consensus_n}), over the {cap}-task send cap — split the send")
            now = await _clock(conn)
            for task in ordered:
                task.sent_at = now
                task.trim_history()
            # Every document passes the write boundary before anything is written: a group id is one of their values.
            rows = [_task_row(task) for task in ordered]
            for group in sorted({t.replica_of for t in ordered if t.replica_of}):
                await conn.execute(
                    "INSERT INTO replica_groups (replica_of, project_id) VALUES (%s, %s) ON CONFLICT (replica_of) DO NOTHING", (group, project_id)
                )
                holder = await (await conn.execute("SELECT project_id FROM replica_groups WHERE replica_of = %s", (group,))).fetchone()
                if holder is not None and holder[0] != project_id:
                    raise ConflictError(
                        f"the consensus group {group} this send names already belongs to another project — its replicas are not sent here",
                        extensions={"group": group},
                    )
            created: list[str] = []
            for task, values in zip(ordered, rows, strict=True):
                row = await (
                    await conn.execute(
                        "INSERT INTO tasks (task_id, project_id, state, assignee, lease_expires_at, replica_of, document, ontology_version) "
                        f"SELECT %s, %s, %s, %s, %s, %s, %s, CASE WHEN %s THEN ({_CURRENT_VERSION}) END WHERE NOT %s OR NOT EXISTS (SELECT 1 FROM tasks held WHERE held.project_id = %s "
                        "AND held.dataset IS NOT DISTINCT FROM %s::text AND held.unit = %s::text AND held.replica = %s::text "
                        "AND (held.item_table IS NULL OR %s::text IS NULL)) ON CONFLICT DO NOTHING RETURNING task_id",
                        (*values, _started(task), project_id, *_unnamed_table(task, default_tables)),
                    )
                ).fetchone()
                if row is not None:
                    created.append(task.task_id)
                    continue
                owner = await (await conn.execute("SELECT project_id FROM tasks WHERE task_id = %s", (task.task_id,))).fetchone()
                if owner is not None and owner[0] != project_id:
                    raise ConflictError(
                        f"the item {task.task_id} this send names already belongs to another project — it is not sent here",
                        extensions={"task": task.task_id},
                    )
            # A group whose every replica the project already held (its unit's) is no group of anything.
            await conn.execute(
                "DELETE FROM replica_groups g WHERE g.project_id = %s AND g.replica_of = ANY(%s) "
                "AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.replica_of = g.replica_of)",
                (project_id, sorted({t.replica_of for t in ordered if t.replica_of})),
            )
            if created:
                await _announce(conn, "items", project_id)
            return created

    async def drop_task(self, project_id: str, task_id: str) -> DropReceipt:
        """Remove one item, its draft and any canonical pick naming it. Idempotent: an absent task is `removed: false`."""
        async with self._transaction() as conn:
            project = await self._lock_project(conn, project_id, write=True)
            if project.state not in DROPPABLE_STATES:
                raise IllegalTransition(
                    "project",
                    project.state,
                    "drop_task",
                    message=f"this project {PROJECT_STATE_WORDS[project.state]}: items are removed while it is a draft or open for labeling",
                )
            gone = await (await conn.execute("DELETE FROM tasks WHERE project_id = %s AND task_id = %s RETURNING task_id", (project_id, task_id))).fetchone()
            if gone is not None:
                project.adjudications = {group: pick for group, pick in project.adjudications.items() if pick.task_id != task_id}
                await self._write_project(conn, project)
                await _announce(conn, "items", project_id)
            total = await (await conn.execute("SELECT count(*) FROM tasks WHERE project_id = %s", (project_id,))).fetchone()
            return DropReceipt(task_id=task_id, removed=gone is not None, total=int(total[0]) if total else 0)

    # ---------------------------------------------------------------------------------------------
    # Reads
    # ---------------------------------------------------------------------------------------------

    async def get_task(self, task_id: str) -> Task | None:
        """One task as every reader sees it: a lapsed claim reads as released."""
        async with self._transaction() as conn:
            row = await (await conn.execute(f"SELECT {_TASK}, clock_timestamp() FROM {_TASKS} WHERE t.task_id = %s", (task_id,))).fetchone()
            return None if row is None else (await self._tasks_of(conn, [row], lapse=True))[0]

    async def pin_time_base(self, task_id: str, base: TimeBase) -> None:
        """Keep ``base`` as the task's item's time base (`MediaRef.time_base`), once its dataset declares it: written only
        where none is kept, so the first door to read it decides it and a later read never moves rows already in it."""
        async with self._transaction() as conn:
            await conn.execute(
                "UPDATE tasks SET document = jsonb_set(document, '{media,time_base}', %s) "
                "WHERE task_id = %s AND coalesce(document #> '{media,time_base}', 'null'::jsonb) = 'null'::jsonb",
                (_stored("a time base", base.model_dump(mode="json")), task_id),
            )

    async def timed_without_base(self, project_id: str) -> list[Task]:
        """The project's accepted items of a recording or a film whose time base is not kept and whose draft holds a timed
        row: what a publish must read the base of before it writes (`annotator.item_time`)."""
        async with self._transaction() as conn:
            rows = await (
                await conn.execute(
                    f"SELECT {_TASK} FROM {_TASKS} JOIN drafts d ON d.task_id = t.task_id "
                    "WHERE t.project_id = %s AND t.state = 'accepted' AND t.document #>> '{media,kind}' IN ('audio', 'video') "
                    "AND coalesce(t.document #> '{media,time_base}', 'null'::jsonb) = 'null'::jsonb "
                    "AND EXISTS (SELECT 1 FROM jsonb_array_elements(d.document -> 'shapes') s WHERE s ? 'time_base' AND s -> 'time_base' <> 'null'::jsonb)",
                    (project_id,),
                )
            ).fetchall()
            return await self._tasks_of(conn, rows, lapse=False)

    async def get_project_task(self, project_id: str, task_id: str) -> Task | None:
        """One task of the project, or `None` for a task id the project does not hold, whether it names a task of another
        project or none at all: a door scoped to a project answers both alike."""
        async with self._transaction() as conn:
            row = await (
                await conn.execute(f"SELECT {_TASK}, clock_timestamp() FROM {_TASKS} WHERE t.task_id = %s AND t.project_id = %s", (task_id, project_id))
            ).fetchone()
            return None if row is None else (await self._tasks_of(conn, [row], lapse=True))[0]

    async def get_tasks(self, project_id: str, task_ids: list[str]) -> list[Task]:
        """The project's tasks among ``task_ids``, in task-id order, lapsed claims released."""
        async with self._transaction() as conn:
            rows = await (
                await conn.execute(
                    f"SELECT {_TASK}, clock_timestamp() FROM {_TASKS} WHERE t.project_id = %s AND t.task_id = ANY(%s) ORDER BY t.task_id",
                    (project_id, task_ids),
                )
            ).fetchall()
            return await self._tasks_of(conn, rows, lapse=True)

    async def get_draft(self, task_id: str) -> Draft | None:
        async with self._transaction() as conn:
            row = await (await conn.execute("SELECT document FROM drafts WHERE task_id = %s", (task_id,))).fetchone()
        return None if row is None else _read_draft(row[0])

    async def task_index(self, project_id: str) -> TaskIndex:
        async with self._transaction() as conn:
            return await _task_index(conn, project_id)

    async def task_page(
        self,
        project_id: str,
        filters: TaskFilter,
        *,
        sort: TaskSort,
        order: SortOrder,
        limit: int,
        offset: int,
        around: str | None = None,
        extras: PageExtras | None = None,
    ) -> tuple[TaskIndex, TaskPage, list[Task], list[Contributor] | None]:
        """The project's index, one filtered page of its items with their documents in the page's order, and what
        ``extras`` asks beside them (each listed item's draft revision and tags on `TaskPage.work`, each one's verdict
        and the filter's counts of them on `TaskPage.judgements` and `TaskPage.judged`, each person's part), all from
        ONE snapshot (a repeatable-read transaction), so the page, its counts, its work and the
        publish precondition beside it never disagree."""
        extras = extras or PageExtras()
        async with self._connection() as conn:
            await conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            index = await _task_index(conn, project_id, named=filters.tasks)
            if filters.label is not None:
                held = await (await conn.execute(f"SELECT {_PROJECT} FROM projects WHERE project_id = %s", (project_id,))).fetchall()
                labels = [name for project in await self._projects_of(conn, held) for name in project.ontology.branch(filters.label)]
                filters = filters.model_copy(update={"labels": labels or [filters.label]})
            if extras.items:
                page = await page_of(conn, project_id, filters, sort=sort, order=order, limit=limit, offset=offset, around=around)
            else:
                page = TaskPage(task_ids=[], matched=0, state_counts={}, offset=offset)
            # The documents' lapsed claims are released on the snapshot's own clock (`now()`), the one the page's filters
            # and counts read a lapse by, so an item counted unassigned is answered unassigned.
            rows = await (
                await conn.execute(f"SELECT {_TASK}, now() FROM {_TASKS} WHERE t.project_id = %s AND t.task_id = ANY(%s)", (project_id, page.task_ids))
            ).fetchall()
            by_id = {task.task_id: task for task in await self._tasks_of(conn, rows, lapse=True)}
            if extras.work:
                page.work = await work_of(conn, page.task_ids)
            if extras.judge:
                page.judgements, page.judged = await judgements_of(conn, project_id=project_id, filters=filters, task_ids=page.task_ids)
            if extras.sampling:
                page.samplings, page.sampled = await samplings_of(conn, project_id=project_id, filters=filters, task_ids=page.task_ids, placed=page.placed)
            if extras.waiting_for is not None:
                page.waiting = await waiting_of(conn, project_id, extras.waiting_for)
            people = await contributors_of(conn, project_id) if extras.contributors else None
        return index, page, [by_id[tid] for tid in page.task_ids if tid in by_id], people

    async def remember_person(self, principal: str, name: str) -> None:
        """Keep the name ``principal``'s own verified token carried, replacing an older one; writes only on a change."""
        async with self._transaction() as conn:
            await conn.execute(
                "INSERT INTO people (principal, name, seen_at) VALUES (%s, %s, clock_timestamp()) "
                "ON CONFLICT (principal) DO UPDATE SET name = EXCLUDED.name, seen_at = EXCLUDED.seen_at WHERE people.name IS DISTINCT FROM EXCLUDED.name",
                (storable_text("a person's principal", principal), storable_text("a person's name", name)),
            )

    async def share_view(self, view: SharedView) -> SharedView:
        """Keep ``view`` under its id, stamped with the database's clock."""
        async with self._transaction() as conn:
            row = await (
                await conn.execute(
                    "INSERT INTO shared_views (view_id, owner, dataset, name, snapshot, shared_at) VALUES (%s, %s, %s, %s, %s, clock_timestamp()) "
                    "RETURNING shared_at",
                    (view.view_id, view.owner, view.dataset, storable_text("a view's name", view.name), Jsonb(view.snapshot)),
                )
            ).fetchone()
        assert row is not None, "INSERT ... RETURNING answers its row"
        return view.model_copy(update={"shared_at": row[0]})

    async def shared_view(self, view_id: str) -> SharedView | None:
        """The shared view ``view_id``, or None when nobody shares one by that id."""
        async with self._transaction() as conn:
            row = await (
                await conn.execute("SELECT view_id, owner, dataset, name, snapshot, shared_at FROM shared_views WHERE view_id = %s", (view_id,))
            ).fetchone()
        return None if row is None else _shared_view(row)

    async def views_shared_by(self, owner: str, dataset: str, *, limit: int) -> list[SharedView]:
        """The views ``owner`` shares of ``dataset``, newest first, at most ``limit``."""
        async with self._transaction() as conn:
            rows = await (
                await conn.execute(
                    "SELECT view_id, owner, dataset, name, snapshot, shared_at FROM shared_views WHERE owner = %s AND dataset = %s "
                    "ORDER BY shared_at DESC, view_id LIMIT %s",
                    (owner, dataset, limit),
                )
            ).fetchall()
        return [_shared_view(row) for row in rows]

    async def unshare_view(self, view_id: str, owner: str) -> bool:
        """Stop sharing ``view_id`` when ``owner`` shares it; whether there was one to stop."""
        async with self._transaction() as conn:
            cursor = await conn.execute("DELETE FROM shared_views WHERE view_id = %s AND owner = %s", (view_id, owner))
        return cursor.rowcount == 1

    async def set_descriptor(self, record: PersonDescriptor, *, expected: int | None) -> PersonDescriptor | None:
        """Keep ``record`` as its dataset's under a new revision and the database's clock, only while the dataset's
        record is still the one at revision ``expected`` (``None``: none). None when it is not: another save or clear came
        first, and nothing was written."""
        async with self._transaction() as conn:
            row = await (await conn.execute("SELECT nextval('descriptor_revisions'), clock_timestamp()")).fetchone()
            assert row is not None, "SELECT answers its row"
            kept = record.model_copy(update={"revision": int(row[0]), "set_at": row[1]})
            values = (kept.source, kept.revision, kept.set_by, kept.set_at, Jsonb(kept.model_dump(mode="json")), kept.dataset)
            if expected is None:
                cursor = await conn.execute(
                    "INSERT INTO descriptors (source, revision, set_by, set_at, document, dataset) VALUES (%s, %s, %s, %s, %s, %s) "
                    "ON CONFLICT (dataset) DO NOTHING",
                    values,
                )
            else:
                cursor = await conn.execute(
                    "UPDATE descriptors SET source = %s, revision = %s, set_by = %s, set_at = %s, document = %s WHERE dataset = %s AND revision = %s",
                    (*values, expected),
                )
        return kept if cursor.rowcount == 1 else None

    async def descriptor(self, dataset: str) -> PersonDescriptor | None:
        """``dataset``'s record, or None when nobody set one."""
        async with self._transaction() as conn:
            row = await (await conn.execute("SELECT document FROM descriptors WHERE dataset = %s", (dataset,))).fetchone()
        return None if row is None else PersonDescriptor.model_validate(row[0])

    async def clear_descriptor(self, dataset: str, *, expected: int) -> int | None:
        """Forget ``dataset``'s record while it is still the one at revision ``expected``: the clear's own revision, drawn
        from the records' sequence so a reader told it knows it is newer than any record it held, or None when the record
        was not that one."""
        async with self._transaction() as conn:
            cursor = await conn.execute("DELETE FROM descriptors WHERE dataset = %s AND revision = %s", (dataset, expected))
            if cursor.rowcount != 1:
                return None
            row = await (await conn.execute("SELECT nextval('descriptor_revisions')")).fetchone()
        assert row is not None, "SELECT answers its row"
        return int(row[0])

    async def names_of(self, principals: Iterable[str]) -> dict[str, str]:
        """The kept name of each of ``principals`` that has one."""
        wanted = sorted(set(principals))
        if not wanted:
            return {}
        async with self._transaction() as conn:
            rows = await (await conn.execute("SELECT principal, name FROM people WHERE principal = ANY(%s)", (wanted,))).fetchall()
        return {str(p): str(n) for p, n in rows}

    async def names_of_workers(self, project_ids: Collection[str]) -> dict[str, str]:
        """The kept name of each person who held, submitted or reviewed an item of ``project_ids``: a shape names who
        saved it, which may be someone who released the item and never submitted it."""
        if not project_ids:
            return {}
        wanted = sorted(project_ids)
        async with self._transaction() as conn:
            rows = await (
                await conn.execute(
                    "SELECT principal, name FROM people WHERE principal IN (SELECT submitted_by FROM tasks WHERE project_id = ANY(%s) "
                    "UNION SELECT reviewed_by FROM tasks WHERE project_id = ANY(%s) "
                    "UNION SELECT jsonb_array_elements_text(holders) FROM tasks WHERE project_id = ANY(%s))",
                    (wanted, wanted, wanted),
                )
            ).fetchall()
        return {str(p): str(n) for p, n in rows}

    async def newest_of_tenant(self, tenant: str, project_ids: Iterable[str], *, limit: int) -> list[str]:
        """Of ``project_ids``, those of ``tenant``, newest first, at most ``limit``: a bounded read of one indexed column
        (`projects_of_tenant`), no document and no count."""
        wanted = sorted(set(project_ids))
        if not wanted or limit <= 0:
            return []
        async with self._transaction() as conn:
            rows = await (
                await conn.execute(
                    "SELECT project_id FROM projects WHERE tenant = %s AND project_id = ANY(%s) ORDER BY created_at DESC, project_id LIMIT %s",
                    (tenant, wanted, limit),
                )
            ).fetchall()
        return [str(r[0]) for r in rows]

    async def worked_replicas(self, project_id: str, subject: str) -> dict[str, set[str]]:
        """Each consensus group of the project ``subject`` holds, held or worked a replica of, with those replicas: what
        the one-replica-per-annotator rule reads (`fire_task`), in one statement for a whole page. The same facts the
        rule reads off the locked siblings: their holder, their holders and their submitter."""
        async with self._transaction() as conn:
            rows = await (
                await conn.execute(
                    "SELECT replica_of, task_id FROM tasks WHERE project_id = %s AND replica_of IS NOT NULL "
                    "AND (assignee = %s OR submitted_by = %s OR holders @> jsonb_build_array(%s::text))",
                    (project_id, subject, subject, subject),
                )
            ).fetchall()
        groups: dict[str, set[str]] = {}
        for group, task_id in rows:
            groups.setdefault(str(group), set()).add(str(task_id))
        return groups

    async def publish_part(self, project_id: str, start: str, *, inclusive: bool, budget: int) -> deque[StoredItem]:
        """The project's items from ``start`` on (past it unless ``inclusive``) in task-id order, each with its draft, as
        many as ``budget`` bytes of stored text hold and at least one; none past the last. As they are stored: reading one
        is :meth:`StoredItem.read`'s, which a run does in a thread."""
        async with self._transaction() as conn:
            # Binary, so a document comes as its own bytes: a text of any other alphabet costs two to four bytes a letter
            # as a Python string, and the parser reads bytes.
            cursor = conn.cursor(binary=True)
            named = {"project": project_id, "start": start, "budget": budget}
            rows = await (await cursor.execute(_PART_FROM if inclusive else _PART_PAST, named)).fetchall()
            versions = await self._ontologies_of(conn, sorted({(project_id, str(row[1])) for row in rows}))
        part: deque[StoredItem] = deque()
        for _, pieces in itertools.groupby(rows, key=operator.itemgetter(0)):
            (task_id, version, read_at, task, draft_format, draft), *more = pieces
            whole = b"".join([draft, *(piece[-1] for piece in more)]) if more else draft
            part.append(StoredItem(task_id=task_id, ontology=versions[project_id, version], read_at=read_at, task=task, draft_format=draft_format, draft=whole))
        return part

    # ---------------------------------------------------------------------------------------------
    # Task transitions
    # ---------------------------------------------------------------------------------------------

    async def _lock_task(self, conn: Connection, task_id: str, *, project_write: bool = False) -> tuple[Task, AnnotationProject, list[Task], datetime]:
        """Lock the task's project, then the task (with every replica of its consensus group, in task-id order), and
        answer the task, its project, its siblings and the database's clock, with a lapsed claim released.

        A task's project and group never change, so they are read before the locks that follow the one order.
        """
        found = await (await conn.execute("SELECT project_id, replica_of FROM tasks WHERE task_id = %s", (task_id,))).fetchone()
        if found is None:
            raise IllegalTransition("task", "absent", "any", message=f"task {task_id} does not exist")
        project_id, group = found
        project = await self._lock_project(conn, project_id, write=project_write)
        if group is None:
            rows = await (await conn.execute(f"SELECT {_TASK}, clock_timestamp() FROM {_TASKS} WHERE t.task_id = %s FOR UPDATE OF t", (task_id,))).fetchall()
        else:
            rows = await (
                await conn.execute(
                    f"SELECT {_TASK}, clock_timestamp() FROM {_TASKS} WHERE t.project_id = %s AND t.replica_of = %s ORDER BY t.task_id FOR UPDATE OF t",
                    (project_id, group),
                )
            ).fetchall()
        task: Task | None = None
        siblings: list[Task] = []
        now: datetime | None = rows[-1][3] if rows else None
        for row_task in await self._tasks_of(conn, rows, lapse=True):
            if row_task.task_id == task_id:
                task = row_task
            else:
                siblings.append(row_task)
        if task is None or now is None:
            raise IllegalTransition("task", "absent", "any", message=f"task {task_id} does not exist")
        return task, project, siblings, now

    async def fire_task(
        self,
        task_id: str,
        *,
        event: str,
        actor: str,
        subject_can_manage: bool = False,
        lease_seconds: int | None = None,
        assignee: str | None = None,
        message: str = "",
        shape_ids: Iterable[str] = (),
        judge_agreed: bool | None = None,
    ) -> Task:
        """Apply one principal's edge of `TASK_EDGES` to the task, in one transaction.

        ``subject_can_manage`` is the checker's answer for ``actor`` on the task's project, stated by the layer that
        asked it (`release` is "lease holder or can_manage"). Everything else is read from the rows this transaction holds.
        ``judge_agreed`` is what a reviewer says of a judge's flags on the submission they decide (`_settle_verdict`).
        """
        async with self._transaction() as conn:
            # `reopen` leaves `accepted`, which voids any canonical pick naming the task: a write to the project.
            task, project, siblings, now = await self._lock_task(conn, task_id, project_write=event in LEAVES_TERMINAL)

            target, permission = task_transition(task.state, event)
            if permission is None:
                raise IllegalTransition("task", task.state, f"{event} (caused by the system, never by a principal)")
            violation = identity_violation(
                event=event, subject=actor, assignee=task.assignee, submitted_by=task.stands_behind, subject_can_manage=subject_can_manage
            )
            if violation is not None:
                raise IllegalTransition("task", task.state, f"{event} ({violation})")
            _refuse_if_frozen(project, task, event)

            # Consensus v1: one replica per annotator per group, against the group's rows this transaction holds, so two
            # claims of two replicas by one person cannot both land. A sibling counts once its recipient ever held it,
            # not only while they hold it: a release does not unsee the work.
            recipient = (assignee or actor) if event == "assign" else actor
            if event in {"claim", "assign"} and task.replica_of:
                for sibling in siblings:
                    if recipient in (sibling.assignee, sibling.submitted_by, *sibling.holders):
                        who = "you hold, held or worked" if recipient == actor else "they hold, held or worked"
                        raise ConflictError(
                            f"one replica per annotator per group: {who} another replica of this item",
                            extensions={"principal": recipient, "replica": sibling.task_id, "group": task.replica_of},
                        )
            if event in {"claim", "assign"} and recipient not in task.holders:
                task.holders.append(recipient)

            if event == "submit":
                # Read from the TASK, captured at send from the project, never from the request: a caller-supplied
                # `review_required` would let an annotator self-accept. The draft is the submission, judged against
                # the ontology the task is labeled by.
                target = submit_target(task.review_required)

            if event in SETTLES_PROPOSALS:
                # A proposal is a model's, and a submitted or accepted item is a person's: each is kept or removed first
                # (ADR 0019). Judged on the draft this transaction holds, at the submit and again at each acceptance,
                # since a reviewer may change the work in review.
                held = await _draft(conn, task_id)
                if unsettled := sum(1 for s in (held.shapes if held else []) if s.status == PROPOSED):
                    raise IllegalTransition("task", task.state, event, message=unsettled_proposals(unsettled, event))
                if event == "submit":
                    # The submission is the item's labels, the shapes a publish would write, judged against the
                    # ontology the task is labeled by: a shape a person turned down neither satisfies a rule nor breaks one.
                    kept, joined = labels_of(held)
                    shapes = [ShapeLike.model_validate(s.model_dump()) for s in kept]
                    links = [LinkLike.model_validate(link.model_dump()) for link in joined]
                    if (contract := validate_against_ontology(task.ontology, shapes, links)) is not None:
                        raise IllegalTransition("task", task.state, event, message=f"this item cannot be submitted yet: {contract}")

            task.transitions.append(Transition(at=now, by=actor, event=event, from_state=task.state, to_state=target))
            leaving_accepted = task.state is TaskState.ACCEPTED
            changed = False
            task.state = target
            if event == "claim":
                # A self-claim: the holder IS the actor. The duration falls back to the project's lease captured at send.
                task.assignee = actor
                task.lease_expires_at = now + _seconds(lease_seconds or task.lease_seconds)
            elif event == "assign":
                # A manager assigns to a NAMED person, and the assignment pins the task: no lease, because the assignee
                # did not choose when to start (§4.2).
                task.assignee = assignee or actor
                task.lease_expires_at = None
            elif event == "save_draft":
                task.lease_expires_at = now + _seconds(lease_seconds or task.lease_seconds)
            elif event == "submit":
                task.submitted_by, task.submitted_at = actor, now
                task.assignee, task.lease_expires_at = None, None
            elif event in {"release", "skip"}:
                task.assignee, task.lease_expires_at = None, None
            elif event in REVIEW_ACTIONS:
                task.reviewed_by, task.reviewed_at = actor, now
                task.review_action = REVIEW_ACTIONS[event]
                if event == "request_changes":
                    # The reviewer's reason travels with the task back to the annotator (§5.2).
                    task.review_notes.append(ReviewNote(by=actor, at=now, action="request_changes", message=message, shape_ids=[str(s) for s in shape_ids]))
            if event in REVIEW_ACTIONS:
                await _settle_verdict(conn, task, event=event, said=judge_agreed)
                if (acceptance := task.auto_acceptance) is not None and acceptance.checked and acceptance.check is None and acceptance.closed_at is None:
                    # A person's check of an automatic acceptance (ADR 0031), judged on the work as they decide it.
                    held = await _draft(conn, task_id)
                    shapes = held.shapes if held else []
                    acceptance.check = AutoCheck(by=actor, at=now, overturned=auto_accept.overturned(acceptance, shapes, event))
                    if event == "request_changes" and held is not None:
                        # Sent back, the model's labels are its proposals again, for the annotator to keep or remove.
                        await _put_draft(conn, task, held, auto_accept.returned(acceptance, shapes), held.links, author=actor, now=now)
            elif judge_agreed is not None:
                raise ConflictError(f"{event} is no review decision: only one says whether a judge's flag was right", extensions={"task": task_id})

            if event == "reopen" and (acceptance := task.auto_acceptance) is not None and acceptance.closed_at is None:
                # Back in people's hands: the model's mark leaves its labels, and whoever submits the item next stands
                # behind them. The acceptance is kept, closed, for the counts.
                acceptance.closed_at = now
                if (held := await _draft(conn, task_id)) is not None:
                    await _put_draft(conn, task, held, auto_accept.unmarked(held.shapes), held.links, author=actor, now=now)
            if leaving_accepted and any(pick.task_id == task_id for pick in project.adjudications.values()):
                # A pick is void once its target leaves `accepted`: a pick surviving reopen, resubmit and re-accept would
                # make canonical work the adjudicator never saw.
                project.adjudications = {group: pick for group, pick in project.adjudications.items() if pick.task_id != task_id}
                changed = True
            if event in LEAVES_TERMINAL:
                changed |= await _items_changed(conn, project, "An item was reopened")
            if changed:
                await self._write_project(conn, project)
            await _write_task(conn, task)
            return task

    # ---------------------------------------------------------------------------------------------
    # A judge's verdicts
    # ---------------------------------------------------------------------------------------------

    async def judgement_of(self, task_id: str, submitted_at: datetime) -> Judgement | None:
        """The verdict on the task's submission of ``submitted_at``, or None when no judge has read it."""
        async with self._transaction() as conn:
            return await _judgement(conn, task_id, submitted_at)

    async def record_judgement(self, verdict: Verdict) -> Judgement:
        """Keep a judge's verdict on a submission, stamped by the database's clock, and answer the one kept: this one, or
        the one another ask recorded first.

        The task's row is locked for share and never written: a review decision holds it for update while it settles
        the submission's verdict, so a verdict is kept either before the decision reads it or not at all, and none is
        left that no reviewer settled.

        Raises:
            ConflictError: The task is no longer in review as that submission (it was decided, or resubmitted).
        """
        async with self._transaction() as conn:
            held = await conn.execute(
                "SELECT 1 FROM tasks WHERE task_id = %s AND state = 'in_review' AND submitted_at = %s FOR SHARE", (verdict.task_id, verdict.submitted_at)
            )
            if await held.fetchone() is None:
                raise ConflictError("this item left review while its judge was asked: the verdict is not kept", extensions={"task": verdict.task_id})
            stamped = Judgement(**verdict.model_dump(), judged_at=await _clock(conn))
            await conn.execute(
                "INSERT INTO judgements (task_id, submitted_at, flagged, document) VALUES (%s, %s, %s, %s) ON CONFLICT (task_id, submitted_at) DO NOTHING",
                (stamped.task_id, stamped.submitted_at, stamped.flagged, _stored("the judgement", stamped.model_dump(mode="json"))),
            )
            kept = await _judgement(conn, verdict.task_id, verdict.submitted_at)
            if kept is None:
                raise RuntimeError(f"the verdict on task {verdict.task_id} was neither kept nor found")
            return kept

    # ---------------------------------------------------------------------------------------------
    # Sampling scores
    # ---------------------------------------------------------------------------------------------

    async def sampling_of(self, task_id: str, model: str) -> Sampling | None:
        """The score ``model`` gave the task's item, or None when it has given none."""
        async with self._transaction() as conn:
            return await _sampling(conn, task_id, model)

    async def record_sampling(self, score: Score) -> Sampling:
        """Keep a model's score on an item, stamped by the database's clock, and answer the one kept: this one, or the one
        another ask of the same model recorded first. A score another model gave the item is replaced.

        The task's row is locked for share and never written, so a score is kept only for a task that is still there.

        Raises:
            NotFoundError: The task was dropped while its score was asked.
        """
        async with self._transaction() as conn:
            held = await conn.execute("SELECT 1 FROM tasks WHERE task_id = %s FOR SHARE", (score.task_id,))
            if await held.fetchone() is None:
                raise NotFoundError(f"task {score.task_id} was dropped while its score was asked")
            await _keep_sampling(conn, score, await _clock(conn))
            kept = await _sampling(conn, score.task_id, score.model)
            if kept is None:
                raise RuntimeError(f"the score on task {score.task_id} was neither kept nor found")
            return kept

    async def scored_among(self, task_ids: list[str], model: str) -> set[str]:
        """Which of ``task_ids`` carry a score by ``model``."""
        async with self._transaction() as conn:
            rows = await (await conn.execute("SELECT task_id FROM samplings WHERE task_id = ANY(%s) AND model = %s", (task_ids, model))).fetchall()
            return {str(row[0]) for row in rows}

    async def record_samplings(self, scores: list[Score]) -> list[Sampling]:
        """Keep each of ``scores`` as `record_sampling` keeps one, in one transaction, and answer those kept, in the
        order given. A score of a task that was dropped meanwhile is left out."""
        async with self._transaction() as conn:
            now = await _clock(conn)
            kept: list[Sampling] = []
            # In task order, so two reads naming overlapping items wait on one another rather than deadlock.
            for score in sorted(scores, key=lambda s: s.task_id):
                held = await conn.execute("SELECT 1 FROM tasks WHERE task_id = %s FOR SHARE", (score.task_id,))
                if await held.fetchone() is None:
                    continue
                await _keep_sampling(conn, score, now)
                if (found := await _sampling(conn, score.task_id, score.model)) is not None:
                    kept.append(found)
            order = {score.task_id: index for index, score in enumerate(scores)}
            return sorted(kept, key=lambda s: order[s.task_id])

    async def record_novelties(self, measures: list[Measure]) -> list[Novelty]:
        """Keep how unlike the labelled items each item was measured to be, replacing what it was measured to be before,
        and answer those kept, in the order given. A measure of a task that was dropped meanwhile is left out."""
        async with self._transaction() as conn:
            now = await _clock(conn)
            kept: list[Novelty] = []
            for measure in sorted(measures, key=lambda m: m.task_id):
                stamped = Novelty(**measure.model_dump(), measured_at=now)
                # Written from the task's own row, so a task that is gone writes nothing.
                written = await conn.execute(
                    "INSERT INTO novelties (task_id, novelty, document) SELECT task_id, %s, %s FROM tasks WHERE task_id = %s FOR SHARE "
                    "ON CONFLICT (task_id) DO UPDATE SET novelty = EXCLUDED.novelty, document = EXCLUDED.document",
                    (stamped.novelty, _stored("the novelty", stamped.model_dump(mode="json")), stamped.task_id),
                )
                if written.rowcount:
                    kept.append(stamped)
            order = {measure.task_id: index for index, measure in enumerate(measures)}
            return sorted(kept, key=lambda n: order[n.task_id])

    async def labelled_units(self, project_id: str, dataset: str, *, default: str | None, limit: int) -> list[ItemKey]:
        """The project's labelled items of ``dataset``, the latest submitted first, at most ``limit`` of each of its tables:
        the items whose work was submitted and is in review or accepted. An item sent naming no dataset is one of the
        deployment's ``default`` dataset, as a send reads it."""
        async with self._transaction() as conn:
            rows = await (
                await conn.execute(
                    "SELECT unit, item_table FROM (SELECT unit, item_table, submitted_at, task_id, "
                    "row_number() OVER (PARTITION BY item_table ORDER BY submitted_at DESC, task_id) AS place FROM tasks "
                    "WHERE project_id = %s AND coalesce(dataset, %s::text) = %s AND state IN ('in_review', 'accepted') AND submitted_at IS NOT NULL "
                    "AND unit IS NOT NULL) of_table WHERE place <= %s ORDER BY submitted_at DESC, task_id",
                    (project_id, default, dataset, limit),
                )
            ).fetchall()
            return [ItemKey(str(unit), table) for unit, table in rows]

    async def published_from(self, dataset: str, *, default: str | None, among: Collection[str] | None, limit: int) -> list[tuple[str, str]]:
        """The projects holding items of ``dataset`` that published, each with its table, the latest published first, at most
        ``limit``: of the projects ``among`` names, or of every one with ``None``. An item sent naming no dataset is one of
        the deployment's ``default`` dataset, as a send reads it."""
        async with self._transaction() as conn:
            rows = await (
                await conn.execute(
                    "SELECT project_id, document #>> '{published,table_id}' FROM projects p WHERE document #>> '{published,table_id}' IS NOT NULL "
                    "AND (%s::text[] IS NULL OR project_id = ANY(%s::text[])) "
                    "AND EXISTS (SELECT 1 FROM tasks t WHERE t.project_id = p.project_id AND (t.dataset = %s OR (%s::boolean AND t.dataset IS NULL))) "
                    "ORDER BY (document #>> '{published,published_at}')::timestamptz DESC, project_id LIMIT %s",
                    (among if among is None else sorted(among), among if among is None else sorted(among), dataset, dataset == default, limit),
                )
            ).fetchall()
            return [(str(project_id), str(table)) for project_id, table in rows]

    async def keep_proposal(self, proposal: Proposal) -> None:
        """Keep what sampling proposed, drop the project's proposals more than a day old, and of this person's on the
        project keep the latest `KEPT_PROPOSALS`: asking again and again grows nothing."""
        async with self._transaction() as conn:
            await conn.execute("DELETE FROM sampling_proposals WHERE project_id = %s AND created_at < now() - interval '1 day'", (proposal.project_id,))
            await conn.execute(
                "INSERT INTO sampling_proposals (proposal_id, project_id, proposed_by, document) VALUES (%s, %s, %s, %s)",
                (proposal.proposal_id, proposal.project_id, proposal.proposed_by, _stored("the proposal", proposal.model_dump(mode="json"))),
            )
            await conn.execute(
                "DELETE FROM sampling_proposals WHERE project_id = %s AND proposed_by = %s AND proposal_id NOT IN ("
                "SELECT proposal_id FROM sampling_proposals WHERE project_id = %s AND proposed_by = %s ORDER BY created_at DESC, proposal_id LIMIT %s)",
                (proposal.project_id, proposal.proposed_by, proposal.project_id, proposal.proposed_by, KEPT_PROPOSALS),
            )

    async def proposal_of(self, project_id: str, proposal_id: str, proposed_by: str) -> Proposal | None:
        """The proposal ``proposed_by`` was given for the project within the last day, or None."""
        async with self._transaction() as conn:
            row = await (
                await conn.execute(
                    "SELECT document FROM sampling_proposals "
                    "WHERE proposal_id = %s AND project_id = %s AND proposed_by = %s AND created_at >= now() - interval '1 day'",
                    (proposal_id, project_id, proposed_by),
                )
            ).fetchone()
            return None if row is None else Proposal.model_validate(row[0])

    async def change_draft(
        self,
        task_id: str,
        *,
        author: str,
        change: DraftChange,
        base_revision: int | None,
        require_base: bool = True,
        origin: DraftOrigin = "human",
        reviewing: bool = False,
        lease_seconds: int | None = None,
        brought_back: Collection[str] = (),
    ) -> Draft:
        """Apply ``change`` to the task's draft in one transaction, bumping its revision and recording it in the history.

        Writable only while the task takes edits (claimed, or in review for a reviewer the caller verified,
        ``reviewing``), only by who may edit it now (`machines.edit_violation`), and not once the project is frozen:
        each checked on the rows this transaction holds, the task's row locked. ``base_revision`` is the revision the
        caller built its change on (0 before the first save): another is a 409, per task, so two tabs cannot silently
        overwrite each other. ``change`` runs on the draft this transaction read and may refuse (it raises, and nothing
        is written). A save into a claim renews its lease, unless the project's automatic acceptance takes the model's
        proposals it brought, and the item leaves the claim accepted or for a person's check (ADR 0031).

        ``brought_back`` names the ids ``change`` may add again, as the canvas's undo of a deleted shape does: a shape it
        adds under one of them that the draft does not hold and its kept history last held (`ReverseChange` keeps a
        removed shape whole) takes that shape's ``created_at`` and ``difficult``. It was first drawn then, and
        ``difficult`` is the item's import flag, which no person sets on the canvas.
        """

        async def changed(conn: Connection, current: Draft | None, now: datetime) -> tuple[list[Shape], list[Link]]:
            shapes, links = change(current, now)
            held = {s.shape_id for s in (current.shapes if current else [])}
            if not (added := [s.shape_id for s in shapes if s.shape_id in brought_back and s.shape_id not in held]):
                return shapes, links
            last = await _last_held(conn, task_id, added)
            kept = {sid: {"created_at": s.created_at, "difficult": s.difficult} for sid, s in last.items()}
            return [s.model_copy(update=kept[s.shape_id]) if s.shape_id in kept else s for s in shapes], links

        async with self._transaction() as conn:
            return await self._write_draft(
                conn,
                task_id,
                author=author,
                change=changed,
                base_revision=base_revision,
                require_base=require_base,
                origin=origin,
                reviewing=reviewing,
                lease_seconds=lease_seconds,
                arrivals=True,
            )

    async def revert_save(self, task_id: str, *, author: str, revision: int, reviewing: bool = False) -> tuple[Draft, int]:
        """Undo the save that wrote ``revision`` of the task's draft, while the work is as that save left it: the shapes
        it changed or removed come back whole (their provenance, status, scores, text, attributes and times) and its
        links as they were, from the undo its history kept (`ReverseChange`). Written as a save is, under the same rules
        and the task's row lock, as a new revision with its own undo, so undoing the revert redoes the save.

        The work is as the save left it when the draft is still at ``revision``, or when every save since has been taken
        back again (`_as_left_by`): undoing a save leaves the work as the save before it left it, so saves are undone
        one after another, and redone the same way. A 409 when the work differs from what the save left, or its history
        no longer keeps the save. Answers the draft written and how many shapes the undo put back or took away."""
        touched = 0

        async def reverted(conn: Connection, current: Draft | None, _now: datetime) -> tuple[list[Shape], list[Link]]:
            nonlocal touched
            at = current.revision if current is not None else 0
            rows = await (
                await conn.execute("SELECT revision, undo FROM draft_history WHERE task_id = %s AND revision >= %s ORDER BY revision DESC", (task_id, revision))
            ).fetchall()
            if current is None or revision > at:
                raise ConflictError(f"annotations changed on the server (loaded v{revision}, now v{at})")
            # The history is trimmed from its oldest end only, so holding ``revision`` is holding every save since.
            if not rows or int(rows[-1][0]) != revision:
                raise ConflictError(f"the history of this item's work no longer keeps the save that wrote v{revision}")
            later = [ReverseChange.model_validate(undo) for _revision, undo in rows[:-1]]
            if not _as_left_by(later, current):
                raise ConflictError(f"annotations changed on the server (loaded v{revision}, now v{at})")
            undo = ReverseChange.model_validate(rows[-1][1])
            touched = len(undo.restore) + len(undo.remove)
            return undo.undo(current.shapes, current.links)

        async with self._transaction() as conn:
            draft = await self._write_draft(conn, task_id, author=author, change=reverted, base_revision=None, require_base=False, reviewing=reviewing)
        return draft, touched

    async def _write_draft(
        self,
        conn: Connection,
        task_id: str,
        *,
        author: str,
        change: Callable[[Connection, Draft | None, datetime], Awaitable[tuple[list[Shape], list[Link]]]],
        base_revision: int | None,
        require_base: bool = True,
        origin: DraftOrigin = "human",
        reviewing: bool = False,
        lease_seconds: int | None = None,
        arrivals: bool = False,
    ) -> Draft:
        """`change_draft`'s write, inside the caller's transaction: the task's row locked, every rule of who may edit it
        now checked on it, the revision checked, ``change`` applied to the draft read, and the draft, its history and the
        claim's renewed lease written. With ``arrivals``, a change that brings a model's proposals is judged by the
        project's automatic acceptance (`annotator.projects.auto_accept`) in this same transaction; a revert puts back
        what was there and brings nothing."""
        task, project, _siblings, now = await self._lock_task(conn, task_id)
        if task.state not in EDIT_PERMISSION or (task.state is TaskState.IN_REVIEW and not reviewing):
            raise IllegalTransition("draft", task.state.value, "save_draft")
        violation = edit_violation(state=task.state, subject=author, assignee=task.assignee, submitted_by=task.stands_behind)
        if violation is not None:
            raise IllegalTransition("draft", violation, "save_draft")
        _refuse_if_frozen(project, task, "save_draft")

        current = await _draft(conn, task_id)
        at = current.revision if current is not None else 0
        if base_revision is None:
            if require_base:
                raise ConflictError(
                    f"this save did not state the version it was built from; the work is at v{at}. Re-read it and send that version as base_version.",
                    extensions={"current_version": at},
                )
        elif base_revision != at:
            # `current_version` is what tells this refusal from every other 409 of the door: the work moved, and a save
            # built on what it is now would be taken.
            raise ConflictError(f"annotations changed on the server (loaded v{base_revision}, now v{at})", extensions={"current_version": at})
        shapes, links = await change(conn, current, now)
        if shapes == (current.shapes if current else []) and links == (current.links if current else []):
            # A change that changes nothing writes nothing: no revision, no history slot, no renewed lease.
            return current or Draft(task_id=task_id, project_id=task.project_id, author=author, revision=0, format_version=LABEL_FORMAT_VERSION)
        _refuse_grouping(task.ontology, current, shapes)
        shapes, answered, returning = await _admit_proposals(conn, task, current, shapes, now)
        acceptance = None
        refused_before, task.auto_refused = task.auto_refused, None
        if arrivals and task.state is TaskState.CLAIMED and auto_accept.accepts(project.auto_accept, current, shapes, answered, returning):
            # Judged as a submit is: a proposal the item's ontology refuses keeps the item with its holder, who reads why.
            proposed = [ShapeLike.model_validate(s.model_dump()) for s in shapes]
            joined = [LinkLike.model_validate(link.model_dump()) for link in links]
            if (contract := validate_against_ontology(task.ontology, proposed, joined)) is not None:
                task.auto_refused = f"the model's proposals were not accepted automatically: {contract}"
            else:
                shapes, acceptance = auto_accept.accept(task_id, project.auto_accept, shapes, asked_by=author, at=now)
        draft = await _put_draft(conn, task, current, shapes, links, author=author, now=now, origin=origin)
        if acceptance is not None:
            # Accepted with no person, or drawn for a person's check: the item leaves its holder either way, and its claim
            # with it. No one submitted it; the acceptance records whose save brought the proposals.
            event = "auto_check" if acceptance.checked else "auto_accept"
            target, _permission = task_transition(task.state, event)
            task.transitions.append(Transition(at=now, by=author, event=event, from_state=task.state, to_state=target))
            task.state, task.assignee, task.lease_expires_at = target, None, None
            task.submitted_at = now
            task.auto_acceptance = acceptance
        elif task.state is TaskState.CLAIMED:
            task.lease_expires_at = now + _seconds(lease_seconds or task.lease_seconds)
        renewed = task.state is TaskState.CLAIMED and task.auto_refused == refused_before
        await _write_task(conn, task, change="lease" if renewed else "task")
        return draft

    async def draft_history(self, task_id: str, *, limit: int) -> list[DraftRevision]:
        """The task's kept saves, newest first, at most ``limit``."""
        async with self._transaction() as conn:
            rows = await (
                await conn.execute(
                    "SELECT revision, saved_at, author, shapes FROM draft_history WHERE task_id = %s ORDER BY revision DESC LIMIT %s",
                    (task_id, limit),
                )
            ).fetchall()
        return [DraftRevision(revision=int(r[0]), saved_at=r[1], author=str(r[2]), shapes=int(r[3])) for r in rows]

    async def draft_at(self, task_id: str, revision: int) -> Draft | None:
        """The task's draft as ``revision`` left it, rebuilt from the draft by undoing every later save, or `None` when the
        history does not keep it (never saved, or past the bound)."""
        async with self._transaction() as conn:
            current = await _draft(conn, task_id)
            rows = await (
                await conn.execute(
                    "SELECT revision, saved_at, author, undo FROM draft_history WHERE task_id = %s AND revision >= %s ORDER BY revision DESC",
                    (task_id, revision),
                )
            ).fetchall()
        if current is None or not rows or int(rows[-1][0]) != revision:
            return None
        shapes, links = current.shapes, current.links
        for row in rows[:-1]:
            shapes, links = ReverseChange.model_validate(row[3]).undo(shapes, links)
        _rev, saved_at, author, _undo = rows[-1]
        return Draft(
            task_id=task_id,
            project_id=current.project_id,
            author=str(author),
            shapes=shapes,
            links=links,
            revision=revision,
            updated_at=saved_at,
            format_version=current.format_version,
        )


async def _last_held(conn: Connection, task_id: str, shape_ids: list[str]) -> dict[str, Shape]:
    """Each of ``shape_ids`` the task's kept history holds removed, as the newest save that removed it found it. An id
    the draft does not hold changed last in the save that removed it, so its newest kept undo is that one."""
    rows = await (
        await conn.execute(
            "SELECT DISTINCT ON (r ->> 'shape_id') r FROM draft_history h, jsonb_array_elements(h.undo -> 'restore') r "
            "WHERE h.task_id = %s AND r ->> 'shape_id' = ANY(%s) ORDER BY r ->> 'shape_id', h.revision DESC",
            (task_id, shape_ids),
        )
    ).fetchall()
    return {shape.shape_id: shape for shape in (Shape.model_validate(row[0]) for row in rows)}


def _as_left_by(later: list[ReverseChange], current: Draft) -> bool:
    """Whether ``current`` is the work as an earlier save left it, given the undo of every save since, newest first:
    whether taking them all back leaves the work as it is now. Shapes are compared by id, since an undo puts a removed
    shape back after the others."""
    shapes, links = current.shapes, current.links
    for undo in later:
        shapes, links = undo.undo(shapes, links)
    return {s.shape_id: s for s in shapes} == {s.shape_id: s for s in current.shapes} and links == current.links


async def _put_draft(
    conn: Connection, task: Task, current: Draft | None, shapes: list[Shape], links: list[Link], *, author: str, now: datetime, origin: DraftOrigin = "human"
) -> Draft:
    """Write the task's next revision of its draft, and the undo of it in its bounded history."""
    draft = Draft(
        task_id=task.task_id,
        project_id=task.project_id,
        author=author,
        shapes=shapes,
        links=links,
        revision=(current.revision if current is not None else 0) + 1,
        updated_at=now,
        origin=origin,
        format_version=LABEL_FORMAT_VERSION,
    )
    await conn.execute(
        "INSERT INTO drafts (task_id, revision, document) VALUES (%s, %s, %s) "
        "ON CONFLICT (task_id) DO UPDATE SET revision = EXCLUDED.revision, document = EXCLUDED.document",
        (task.task_id, draft.revision, _stored_draft(draft)),
    )
    undo = storable_json("the save's history", ReverseChange.of(current, shapes, links).model_dump(mode="json"))
    await conn.execute(
        "INSERT INTO draft_history (task_id, revision, saved_at, author, shapes, bytes, undo) VALUES (%s, %s, %s, %s, %s, %s, %s::jsonb)",
        (task.task_id, draft.revision, now, storable_text("the save's author", author), len(shapes), len(undo.encode()), undo),
    )
    await _trim_history(conn, task.task_id)
    await _announce(conn, "draft", task.project_id, task.task_id)
    return draft


_ISSUED_BY_PROPOSAL: Final = "SELECT document FROM issued_proposals WHERE task_id = %s AND proposal_id = ANY(%s)"
_ISSUED_BY_ANSWER: Final = "SELECT document FROM issued_proposals WHERE task_id = %s AND answer_id = ANY(%s)"


async def _issued(conn: Connection, task_id: str, where: Literal["proposal_id", "answer_id"], values: list[str]) -> dict[str, issued.IssuedProposal]:
    query = _ISSUED_BY_PROPOSAL if where == "proposal_id" else _ISSUED_BY_ANSWER
    rows = await (await conn.execute(query, (task_id, values))).fetchall()
    return {r.proposal_id: r for r in (issued.IssuedProposal.model_validate(row[0]) for row in rows)}


async def _admit_proposals(
    conn: Connection, task: Task, before: Draft | None, shapes: list[Shape], now: datetime
) -> tuple[list[Shape], list[issued.IssuedProposal], set[str]]:
    """``shapes`` with every row a change brings that names a model admitted against what the workbench issued on the
    item (`annotator.projects.issued`): one it never issued is refused, and one a person changed in any field is marked
    so. Every proposal of each answer a change brings a row of is kept as the model's (`model_proposals`), from the issued
    record, so what became of it is read later (`AnnotatorStore.model_outcomes`): one the save left out counts as
    removed, since a person chose it. Issues are kept, so a revert that brings a row back is judged against its issue
    again. A proposal the change replaced with the same model's new ones, as asking a model again does, is forgotten
    with the rest of its answer nobody holds, since no person decided it.

    Answered beside the shapes: every proposal of each answer the work holds a row of, and the proposals the change
    brings back rather than brings (those `model_proposals` already kept: they were on the item, and a person removed
    them since), what automatic acceptance judges the item by (`annotator.projects.auto_accept.accepts`)."""
    prior = {s.shape_id: s for s in (before.shapes if before else [])}
    named = [s.shape_id for s in [*shapes, *prior.values()] if issued.claims_a_model(s)]
    if not named:
        return shapes, [], set()
    records = await _issued(conn, task.task_id, "proposal_id", named)
    claimed = [s for s in shapes if s.shape_id not in prior and issued.claims_a_model(s)]
    admitted = {s.shape_id: s for s in issued.admit(claimed, records, now=now)}
    shapes = [admitted.get(s.shape_id, s) for s in shapes]
    kept = {s.shape_id for s in shapes}
    held = {records[s.shape_id].answer_id for s in shapes if s.shape_id in records}
    answers = await _issued(conn, task.task_id, "answer_id", sorted(held)) if held else {}
    returning: set[str] = set()
    if admitted:
        known = await conn.execute("SELECT shape_id FROM model_proposals WHERE task_id = %s AND shape_id = ANY(%s)", (task.task_id, list(admitted)))
        returning = {str(row[0]) for row in await known.fetchall()}
        asked = {f"{MODEL_SOURCE}{records[sid].model}" for sid in admitted}
        gone = {sid for sid, s in prior.items() if sid not in kept and s.status == PROPOSED and s.source in asked and sid in records}
        if gone:
            siblings = await _issued(conn, task.task_id, "answer_id", sorted({records[sid].answer_id for sid in gone}))
            replaced = sorted(sid for sid in siblings if sid not in kept)
            await conn.execute("DELETE FROM model_proposals WHERE task_id = %s AND shape_id = ANY(%s)", (task.task_id, replaced))
        new_answers = {records[sid].answer_id for sid in admitted}
        async with conn.cursor() as cur:
            await cur.executemany(
                "INSERT INTO model_proposals (task_id, shape_id, project_id, model, version, score, proposed_at) VALUES (%s, %s, %s, %s, %s, %s, %s) "
                "ON CONFLICT (task_id, shape_id) DO NOTHING",
                [(task.task_id, r.proposal_id, task.project_id, r.model, r.version, r.score, now) for r in answers.values() if r.answer_id in new_answers],
            )
    return shapes, list(answers.values()), returning


#: Which of a project's tasks nobody has started: one still unassigned, never held (a release leaves its holder in
#: `holders`) and with no draft.
_UNSTARTED: Final = (
    "t.project_id = %s AND t.state = 'unassigned' "
    "AND jsonb_array_length(coalesce(t.document -> 'holders', '[]'::jsonb)) = 0 "
    "AND NOT EXISTS (SELECT 1 FROM drafts d WHERE d.task_id = t.task_id)"
)


async def _unstarted_of(conn: Connection, project_id: str, kinds: Sequence[MediaKind]) -> dict[MediaKind, tuple[int, list[str]]]:
    """Of the project's items nobody has started, those of each of ``kinds``: how many (an item's replicas once) and what
    the first are called. Called under the project's write lock, as `_update_unstarted` is."""
    if not kinds:
        return {}
    rows = await (
        await conn.execute(
            "SELECT kind, count(*), (array_agg(name ORDER BY name))[1:%s] FROM ("
            "SELECT DISTINCT t.document #>> '{media,kind}' AS kind, coalesce(t.document #>> '{source,keys,0}', t.task_id) AS name "
            f"FROM tasks t WHERE {_UNSTARTED} AND t.document #>> '{{media,kind}}' = ANY(%s)) items GROUP BY kind",
            (NAMED_IN_A_REFUSAL, project_id, list(kinds)),
        )
    ).fetchall()
    return {kind: (count, names) for kind, count, names in rows}


#: The items one statement takes a class off suggestions of: 100,000 items of 50 suggestions each took one statement past
#: the 30 s it may run (`ANNOTATOR_STATE_STATEMENT_TIMEOUT_SECONDS`), on the pinned PostgreSQL, 2026-12-28.
_UNLABELLED_AT_ONCE: Final = 2_000


async def _unlabel_suggestions(conn: Connection, project_id: str, ontology: LabelOntology) -> int:
    """Take the class off every suggestion of the project's unstarted items that ``ontology`` lets it carry no longer
    (`LabelOntology.class_takes`, as a model's answer is judged): its shape, model and score stay. How many lost it, a
    suggestion of a consensus item's replicas once. Called under the project's write lock, as `_update_unstarted` is."""
    if not ontology.classes:
        return 0
    carried = Jsonb({shape: [label for label in ontology.offered if ontology.class_takes(label, shape)] for shape in get_args(ShapeType)})
    # An item's replicas together, so a suggestion they share is counted once.
    items = await (
        await conn.execute(
            f"SELECT array_agg(t.task_id) FROM tasks t WHERE {_UNSTARTED} AND jsonb_array_length(coalesce(t.document -> 'prediction', '[]'::jsonb)) > 0 "
            "GROUP BY coalesce(t.replica_of, t.task_id)",
            (project_id,),
        )
    ).fetchall()
    lost = 0
    for start in range(0, len(items), _UNLABELLED_AT_ONCE):
        tasks = [task_id for (replicas,) in items[start : start + _UNLABELLED_AT_ONCE] for task_id in replicas]
        row = await (
            await conn.execute(
                "WITH judged AS ("
                "SELECT t.task_id, coalesce(t.replica_of, t.task_id) AS item, s.shape, s.place, "
                "coalesce(s.shape ->> 'label', '') <> '' AND NOT coalesce(%s::jsonb -> (s.shape ->> 'shape_type') ? (s.shape ->> 'label'), false) AS lost "
                "FROM tasks t, jsonb_array_elements(t.document -> 'prediction') WITH ORDINALITY AS s (shape, place) "
                "WHERE t.task_id = ANY(%s)"
                "), changed AS ("
                "SELECT task_id, item, count(*) FILTER (WHERE lost) AS lost, "
                "jsonb_agg(CASE WHEN lost THEN jsonb_set(shape, '{label}', 'null') ELSE shape END ORDER BY place) AS prediction "
                "FROM judged GROUP BY task_id, item HAVING bool_or(lost)"
                "), written AS ("
                "UPDATE tasks t SET document = jsonb_set(t.document, '{prediction}', changed.prediction) FROM changed WHERE t.task_id = changed.task_id"
                ") SELECT coalesce(sum(lost), 0) FROM (SELECT max(lost) AS lost FROM changed GROUP BY item) items",
                (carried, tasks),
            )
        ).fetchone()
        lost += int(row[0]) if row else 0
    return lost


async def _update_unstarted(conn: Connection, project_id: str, fields: dict[str, Any]) -> None:
    """Write ``fields`` into every task of the project nobody has started (`_UNSTARTED`). A task someone claimed,
    drew on or submitted keeps what it captured
    at send, so a setting changed mid-flight never re-judges work already done. Called under the project's write lock,
    which every task transition and every send waits on, so no task starts between the read and the write."""
    await conn.execute(
        f"UPDATE tasks t SET document = t.document || %s WHERE {_UNSTARTED}",
        (_stored("the project's settings", fields), project_id),
    )
    await _announce(conn, "items", project_id)


def _refuse_grouping(ontology: LabelOntology, current: Draft | None, shapes: list[Shape]) -> None:
    """Refuse a label this change gives that only groups other classes. Any other label no class has is refused where the
    work is submitted, since a draft may hold what is still to be settled; this one no picker offers.

    Raises:
        UnprocessableError: Such a label is given, named with what to choose instead.
    """
    held = {s.shape_id: s.label for s in current.shapes} if current else {}
    for label in {s.label for s in shapes if held.get(s.shape_id) != s.label}:
        if (refused := ontology.only_groups(label)) is not None:
            raise UnprocessableError(refused)


def _captured(project: AnnotationProject, tasks: list[Task]) -> list[Task]:
    """The tasks as the project held now makes them: each stamped with its review rule, claim lease and ontology, its
    predictions judged against that ontology, and on a consensus project a single item made into its replicas.

    Raises:
        ConflictError: No class of the project can mark some of the items, or a prediction is outside its ontology.
    """
    of_kind: dict[MediaKind, list[str]] = {}
    for task in tasks:
        of_kind.setdefault(task.media.kind, []).append(task.source.keys[0] if task.source.keys else task.task_id)
    if (refused := unmarkable(project.ontology, {kind: (len(names), names) for kind, names in of_kind.items()})) is not None:
        raise ConflictError(f"nothing was sent: {refused}")
    out: list[Task] = []
    for index, task in enumerate(tasks):
        violation = membership_violation(project.ontology, [ShapeLike.model_validate(s.model_dump()) for s in task.prediction])
        if violation is not None:
            raise ConflictError(f"item {index + 1} of {len(tasks)}: {violation}")
        captured = task.model_copy(update={"review_required": project.review_required, "lease_seconds": project.lease_seconds, "ontology": project.ontology})
        if project.consensus_n == 1 or task.replica_of is not None:
            out.append(captured)
            continue
        out.extend(
            captured.model_copy(update={"task_id": f"{task.task_id}-r{k}", "replica_of": task.task_id}, deep=True) for k in range(1, project.consensus_n + 1)
        )
    return out


async def _keep_ontology(conn: Connection, project_id: str, ontology: LabelOntology) -> str:
    """Keep ``ontology`` as a version of the project's classes, once whatever number of times it is set, and answer the version."""
    row = await (
        await conn.execute(
            "WITH said AS (SELECT %s::text AS project_id, %s::jsonb AS document), "
            "kept AS (INSERT INTO ontologies (project_id, version, document) SELECT project_id, annotator_ontology_version(document), document FROM said "
            "ON CONFLICT DO NOTHING) SELECT annotator_ontology_version(document) FROM said",
            (project_id, _stored("the project's classes", ontology.model_dump(mode="json"))),
        )
    ).fetchone()
    assert row is not None, "a SELECT of one row answers it"
    return str(row[0])


async def _trim_history(conn: Connection, task_id: str) -> None:
    """Keep the task's newest saves: at most `MAX_DRAFT_HISTORY`, and as many of them as `MAX_HISTORY_BYTES` holds."""
    rows = await (await conn.execute("SELECT revision, bytes FROM draft_history WHERE task_id = %s ORDER BY revision DESC", (task_id,))).fetchall()
    total, oldest = 0, None
    for count, (rev, size) in enumerate(rows, start=1):
        total += int(size)
        if count > MAX_DRAFT_HISTORY or (total > MAX_HISTORY_BYTES and count > 1):
            break
        oldest = int(rev)
    if oldest is not None:
        await conn.execute("DELETE FROM draft_history WHERE task_id = %s AND revision < %s", (task_id, oldest))


def _is_replica_of(task_id: str, group: str) -> bool:
    prefix = f"{group}-r"
    return task_id.startswith(prefix) and task_id[len(prefix) :].isdigit()


class ExportFenced(ConflictError):
    """An export run's write to its record, refused: another run holds the export now, or its lease lapsed."""


async def _write_export(conn: Connection, export: ProjectExport) -> None:
    """Write the export's row, which the transaction holds. One that ended is held by no run."""
    await conn.execute(
        "UPDATE exports SET state = %(state)s, document = %(document)s, owner = CASE WHEN %(state)s = 'writing' THEN owner END, "
        "lease_until = CASE WHEN %(state)s = 'writing' THEN lease_until END WHERE export_id = %(export)s",
        {"state": str(export.state), "document": _stored("the export", export.model_dump(mode="json")), "export": export.export_id},
    )


async def _items_changed(conn: Connection, project: AnnotationProject, what: str) -> bool:
    """End what was being written of the project's items as they stood, now that one of them is to change (``what``, a
    sentence without its end), in the transaction that changes it: an export not written to its end goes no further and
    says so, and a publish that failed with part of it written is not gone on with, while one that wrote nothing is
    planned again. Whether the project was changed."""
    rows = await (
        await conn.execute(
            "SELECT document FROM exports WHERE project_id = %s AND state <> 'written' ORDER BY export_id FOR NO KEY UPDATE", (project.project_id,)
        )
    ).fetchall()
    for (document,) in rows:
        export = ProjectExport.model_validate(document)
        if export.state is ExportState.WRITING:
            export.state, export.finished_at = ExportState.FAILED, await _clock(conn)
            export.error = f"{what} while this export was being written. {EXPORT_ONCE_SETTLED}"
        elif export.resumable:
            export.error = f"{what}, so this export cannot go on. {EXPORT_ONCE_SETTLED}"
        else:
            continue
        export.resumable = False
        await _write_export(conn, export)
        await _announce(conn, "items", project.project_id)
    if (writes := project.pending_writes) is None:
        return False
    if writes.sent:
        writes.outdated = True
    else:
        project.pending_writes = None
    return True


def _seconds(seconds: int) -> timedelta:
    return timedelta(seconds=seconds)


async def _clock(conn: Connection) -> datetime:
    """The database's clock: the one every replica's leases and stamps are read against."""
    row = await (await conn.execute("SELECT clock_timestamp()")).fetchone()
    if row is None:
        raise RuntimeError("the database answered no clock")
    return cast("datetime", row[0])


async def _judgement(conn: Connection, task_id: str, submitted_at: datetime) -> Judgement | None:
    row = await (await conn.execute("SELECT document FROM judgements WHERE task_id = %s AND submitted_at = %s", (task_id, submitted_at))).fetchone()
    return None if row is None else Judgement.model_validate(row[0])


async def _keep_sampling(conn: Connection, score: Score, now: datetime) -> None:
    """Write ``score`` unless its model already scored the task: the first score of a model stands, and a score another
    model gave is replaced."""
    stamped = Sampling(**score.model_dump(), scored_at=now)
    await conn.execute(
        "INSERT INTO samplings (task_id, model, doubt, document) VALUES (%s, %s, %s, %s) "
        "ON CONFLICT (task_id) DO UPDATE SET model = EXCLUDED.model, doubt = EXCLUDED.doubt, document = EXCLUDED.document "
        "WHERE samplings.model <> EXCLUDED.model",
        (stamped.task_id, stamped.model, stamped.score, _stored("the sampling score", stamped.model_dump(mode="json"))),
    )


async def _sampling(conn: Connection, task_id: str, model: str) -> Sampling | None:
    row = await (await conn.execute("SELECT document FROM samplings WHERE task_id = %s AND model = %s", (task_id, model))).fetchone()
    return None if row is None else Sampling.model_validate(row[0])


async def _settle_verdict(conn: Connection, task: Task, *, event: str, said: bool | None) -> None:
    """Record the review decision ``task`` now carries on the verdict of the submission it decided, inside the
    transaction that decides it: who, when and which, and on a flagged one whether they agreed with the flags
    (`agreed_with`).

    Raises:
        ConflictError: The reviewer says whether a flag was right, and the submission carries none.
    """
    verdict = None if task.submitted_at is None else await _judgement(conn, task.task_id, task.submitted_at)
    flagged = verdict is not None and verdict.flagged
    if said is not None and not flagged:
        raise ConflictError("this item carries no judge's flag to agree or disagree with", extensions={"task": task.task_id})
    if verdict is None:
        return
    verdict.settled_by, verdict.settled_at, verdict.settled_action = task.reviewed_by, task.reviewed_at, task.review_action
    verdict.agreed = agreed_with(event, said) if verdict.flagged else None
    await conn.execute(
        "UPDATE judgements SET document = %s WHERE task_id = %s AND submitted_at = %s",
        (_stored("the judgement", verdict.model_dump(mode="json")), verdict.task_id, verdict.submitted_at),
    )


async def _draft(conn: Connection, task_id: str) -> Draft | None:
    row = await (await conn.execute("SELECT document FROM drafts WHERE task_id = %s", (task_id,))).fetchone()
    return None if row is None else _read_draft(row[0])


def _unnamed_table(task: Task, default_tables: Collection[str]) -> tuple[Any, ...]:
    """What tells whether the project holds ``task``'s row under an item that records no table, or, where it is ``task``
    that records none, under any: whether to look, and the row looked for. The unique index tells the rest."""
    source = task.source
    replica = task.task_id.removeprefix(f"{task.replica_of}-r") if task.replica_of else ""
    unit = source.keys[0] if source.keys else None
    return (source.table is None or source.table in default_tables, task.project_id, source.where, unit, replica, source.table)


def _task_document(task: Task) -> dict[str, Any]:
    """The task as its row's document holds it: its classes are a version its row names (`tasks.ontology_version`)."""
    return task.model_dump(mode="json", exclude={ONTOLOGY_FIELD})


def _project_document(project: AnnotationProject) -> dict[str, Any]:
    """The project as its row's document holds it. Its classes are a version the row names, and its counts are read, never
    stored: a stored count and the rows it counts are two truths."""
    return project.model_dump(mode="json", exclude={"counts", ONTOLOGY_FIELD})


def _started(task: Task) -> bool:
    """Whether someone has started the task (`_UNSTARTED`, of a task in hand): it is held, or was."""
    return task.state is not TaskState.UNASSIGNED or bool(task.holders)


def _task_row(task: Task) -> tuple[Any, ...]:
    # The document is checked first: every text column below is a copy of one of its values.
    document = _stored("the task", _task_document(task))
    return (task.task_id, task.project_id, str(task.state), task.assignee, task.lease_expires_at, task.replica_of, document)


async def _write_task(conn: Connection, task: Task, *, change: Literal["task", "lease"] = "task") -> None:
    # The history is bounded here, at the one seam every task write goes through: the document is rewritten whole, so an
    # unbounded trail would make each event cost more than the last.
    task.trim_history()
    document = _stored("the task", _task_document(task))
    # Only a row this write changes is written, and only then is the task announced: a save that leaves the record as it
    # was (a reviewer's edit of work in review) tells nobody that the task changed, since nothing a reader of the task
    # may read did. A save into a claim renews its lease, which the task's own read shows, so that one is announced as
    # what it is (``change``): an open page shows the lease it names and reads nothing.
    written = await conn.execute(
        "UPDATE tasks SET state = %s, assignee = %s, lease_expires_at = %s, document = %s, "
        # The classes a task is started with are its own from then on: the project's of now, whose row this transaction holds.
        f"ontology_version = CASE WHEN %s THEN coalesce(ontology_version, ({_CURRENT_VERSION})) END WHERE task_id = %s "
        "AND (state IS DISTINCT FROM %s OR assignee IS DISTINCT FROM %s OR lease_expires_at IS DISTINCT FROM %s OR document IS DISTINCT FROM %s)",
        (
            *(str(task.state), task.assignee, task.lease_expires_at, document),
            *(_started(task), task.project_id, task.task_id),
            *(str(task.state), task.assignee, task.lease_expires_at, document),
        ),
    )
    if written.rowcount:
        await _announce(conn, change, task.project_id, task.task_id)


async def _announce(conn: Connection, kind: Literal["task", "lease", "draft", "items"], project_id: str, task_id: str | None = None) -> None:
    """Announce, on `LIVE_CHANNEL` and as part of this transaction, that something of the project changed: one task's
    record (``task``), no more of it than its claim's lease (``lease``), one task's draft (``draft``), or which
    items the project holds, what they take from it and the state it is in (``items``). Ids only (`LIVE_CHANNEL`); a
    listener reads what they name and judges each receiver before telling anyone."""
    payload = {"k": kind, "p": project_id} | ({} if task_id is None else {"t": task_id})
    await conn.execute("SELECT pg_notify(%s, %s)", (LIVE_CHANNEL, json.dumps(payload, separators=(",", ":"))))


#: The way on from an export whose items changed.
EXPORT_ONCE_SETTLED: Final = "Export again once every item is accepted or skipped."
#: What a door says of a target or an export the project no longer names.
TARGET_GONE: Final = "This place to export to was removed from the project. Add it again to export to it."
EXPORT_GONE: Final = "The project no longer keeps this export. Export again to start a new one."


async def _refuse_second_export(conn: Connection, project: AnnotationProject, kind: ExportKind, location: str) -> None:
    """Refuse an export to a place another one is being written to, while the transaction holds the project: the two would
    hold the same rows, and a double click starts both."""
    row = await (
        await conn.execute(
            "SELECT 1 FROM exports WHERE project_id = %s AND state = 'writing' AND document ->> 'kind' = %s AND document ->> 'location' = %s LIMIT 1",
            (project.project_id, str(kind), location),
        )
    ).fetchone()
    if row is not None:
        raise IllegalTransition(
            "project", project.state, "export", message="An export to this place is being written now. Wait until it ends, then export again."
        )


async def _refuse_unexportable(conn: Connection, project: AnnotationProject) -> TaskIndex:
    """Refuse an export of a project its publish would refuse: one not frozen (or past), or whose items are not all
    terminal (§5.1), read from the task rows while the transaction holds the project, so nothing is recorded first. The
    index it judged by."""
    if project.state not in PROJECT_EXPORT_STATES:
        raise IllegalTransition(
            "project", project.state, "export", message=f"A project is exported once its labeling is closed, and this one {PROJECT_STATE_WORDS[project.state]}."
        )
    index = await _task_index(conn, project.project_id)
    if not index.total:
        raise IllegalTransition("project", project.state, "export", message="The project has no items to export.")
    if not index.may_publish:
        raise IllegalTransition(
            "project",
            project.state,
            "export",
            message=f"Every item must be accepted or skipped before the project is exported. {index.terminal} of {index.total} are.",
        )
    return index


async def _task_index(conn: Connection, project_id: str, *, named: list[str] | None = None) -> TaskIndex:
    """How many of the project's tasks are in each state, as a reader sees them, and the publish precondition: one
    aggregate over the project's rows, whatever their number, never a list of them. Of the ``named`` tasks alone where a
    read names some, which costs their rows; whether the project may publish is then not known, and not said."""
    rows = await (
        await conn.execute(
            "SELECT state, count(*) FROM task_states WHERE project_id = %(project)s "
            + ("" if named is None else "AND task_id = ANY(%(named)s) ")
            + "GROUP BY state",
            {"project": project_id, "named": named},
        )
    ).fetchall()
    counts = dict.fromkeys(TaskState, 0)
    for state, count in rows:
        counts[TaskState(state)] = int(count)
    total = sum(counts.values())
    terminal = sum(counts[s] for s in TERMINAL_TASK_STATES)
    return TaskIndex(counts=counts, total=total, terminal=terminal, may_publish=named is None and terminal == total)
