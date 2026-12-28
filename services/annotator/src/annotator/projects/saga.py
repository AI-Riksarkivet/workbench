"""The publish saga — project → lakehouse, crash-safe without a workflow engine.

Every step is idempotent by key, so running the saga again after any crash converges on one publish. The key is
`AnnotationProject.pending_publish_id`, minted once at the `publish` transition and reused by every retry: the table id
derives from it, and so does each write's ``Idempotency-Key`` (:func:`write_key`).

| step | run twice |
| --- | --- |
| read the project and its tasks | pure read |
| build the plan and cut its batches | pure; a replay is byte-identical (`build_plan` sorts everything derived, `batch_bounds` reads the rows alone) |
| create the namespace | `ExistOk`, under its key; one that already exists is success |
| write batch k (the first a create, each later one an insert) | under its key with the same bytes: the catalog answers a resend with the first answer and commits nothing; a batch whose answer was recorded is not sent again |
| record the publish | set once; the second call answers the first record |
| read the lineage back | a read; kept on the record |
| fire `publish_succeeded` | already `published` ⇒ `IllegalTransition`, swallowed as converged |

A batch is recorded in the store before it is sent, with the SHA-256 of its body, and its version once answered
(`AnnotatorStore.intend_batch`, `record_batch`). So a run cut short resumes at the first batch whose answer was not had,
and sends it again only with the bytes first sent under its key: rebuilt from the same rows they encode the same
(`annotator.projects.publish.encode_batch`), and a body that does not is refused rather than sent under a used key.

Readers may see a partial table between two batches' commits (owner, 2026-11-30); a table holds the whole publish once
it holds `annotation.row_count` rows, the key its schema carries from its first version (`table_metadata`).

The same table holds for two runs at once, which a lease that lapsed under a slow step allows: both write each batch
under its one key, the record is set once, and the later `publish_succeeded` converges. A run that finds its lease gone
before a step stops with nothing recorded (`LostLease`).

The tasks are read from the store in one statement while the project is `publishing`, a state in which no task
transition is taken (`annotator.state.store`), so the plan is built from the rows the `publish` transition judged.

The transport is injected (`Publisher`), so every path here runs against a real store with no catalog.
"""

from __future__ import annotations

import asyncio
import hashlib
import itertools
import logging
import uuid
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Protocol

from pydantic import BaseModel, ConfigDict, Field

from annotator.projects.machines import IllegalTransition
from annotator.projects.models import (
    AnnotationProject,
    ProjectState,
    PublishBatch,
    PublishFence,
    PublishFenced,
    PublishLineage,
    PublishRecord,
    PublishWrites,
)
from annotator.projects.publish import (
    PublishPlan,
    PublishRefusal,
    batch_bounds,
    build_plan,
    encode_batch,
    publish_inputs,
    table_metadata,
)
from workbench.lancekit.catalog import KeyInFlightError
from workbench.naming import CATALOG_DELIMITER


if TYPE_CHECKING:
    from annotator.state.store import AnnotatorStore


logger = logging.getLogger(__name__)

#: The most inputs one write's run may name: each is one authorization check on the catalog's commit path. Not in the
#: published contract; read off Sjöbod `services/catalog/src/catalog/core/run_context.py` (`MAX_INPUTS`) at `d057ecfb4`.
MAX_INPUTS = 64
#: The largest body a catalog write door takes (`docs/sjobod/catalog-openapi.json`: the catalog refuses a body over
#: 256 MiB). A batch is cut well under it (`ANNOTATOR_PUBLISH_BATCH_BYTES`); one row alone past it cannot be written.
CATALOG_BODY_CAP = 256 * 1024 * 1024


class PublishRun(BaseModel):
    """The run every write of one publish names (`docs/sjobod/WRITE-GOVERNANCE.md`): its id, a UUID, and the lakehouse
    tables its items were read from, each at the version captured at send."""

    model_config = ConfigDict(frozen=True)

    run_id: str
    inputs: list[tuple[str, int]] = Field(default_factory=list)


class VersionProvenance(BaseModel):
    """What the lakehouse's lineage holds of one version's commit (`GET /management/v1/table/{id}/provenance`): the run
    it was made under, and the tables it declared it read, those the caller may not see left out."""

    version: int
    run_id: str | None = None
    #: The qualified names (``<source>~<id>``) of the inputs the lakehouse recorded.
    inputs: list[str] = Field(default_factory=list)
    complete: bool = True


class Publisher(Protocol):
    """The lakehouse side of the saga, injected so the orchestration is testable without a catalog.

    Implementations post through the catalog's REST API — **the annotator never writes Lance
    directly** (§7.1), because the catalog is what seeds FGA ownership on the new table and emits
    the lineage events with the caller's verified identity.
    """

    @property
    def lakehouse(self) -> str:
        """The name of the lakehouse source it writes to (`workbench.sources`): only that source's tables are inputs."""
        ...

    async def requires_run(self, namespace: str) -> bool:
        """Whether the lakehouse requires a write under ``namespace`` to name its run and inputs: any namespace on its
        path declares the run rule (`docs/sjobod/WRITE-GOVERNANCE.md`)."""
        ...

    async def unreadable(self, tables: list[str]) -> list[str]:
        """Of ``tables`` (qualified names), those the writing identity may not read: the lakehouse refuses a write naming
        one as an input."""
        ...

    async def create_namespace(
        self, namespace: str, *, key: str, renew: Callable[[], Awaitable[None]] | None = None, waiting: Callable[[], Awaitable[None]] | None = None
    ) -> None:
        """Create ``namespace`` (its parent the warehouse) if it is missing, declaring no run rule; one that exists is
        success. ``renew`` and ``waiting`` are :meth:`write_batch`'s.

        Raises:
            CannotGoOn: The lakehouse still did not take it after every wait, and it does not exist.
        """
        ...

    async def write_batch(
        self,
        table_id: str,
        body: bytes,
        *,
        create: bool,
        key: str,
        run: PublishRun,
        renew: Callable[[], Awaitable[None]] | None = None,
        waiting: Callable[[], Awaitable[None]] | None = None,
    ) -> int:
        """Write one batch's Arrow body under ``key``: the table's create (``exist_ok``) for the first, an insert for each
        later one. Answers the version it committed. A resend after an answer that did not say whether the write applied
        sends the same bytes under the same key; ``renew`` is called before every send and every wait, so none outlasts
        the run's lease, and ``waiting`` once, when the lakehouse first answers that an earlier request under the key has
        not finished.

        Raises:
            KeyInFlightError: It still answered so after every wait: whether the write landed is the table's to say.
        """
        ...

    async def provenance(self, table_id: str, version: int) -> VersionProvenance | None:
        """What the lakehouse's lineage holds of ``version``'s commit, or None where it recorded none."""
        ...

    async def table_rows(self, table_id: str) -> tuple[int, int] | None:
        """The table's latest version and how many rows it holds, or None where there is no table."""
        ...


class PublishOutcome(BaseModel):
    """What the saga did. `already_published` distinguishes a converged retry from fresh work —
    without it a caller cannot tell "I published this" from "this was already published"."""

    model_config = ConfigDict(frozen=True)

    project_id: str
    publish_id: str
    table_id: str
    version: int
    rows: int
    shapes: int
    #: The batches this run wrote: those an earlier run of the same publish wrote are not written again.
    batches_written: int = 0
    already_published: bool = False


# The catalog's identifier delimiter is `CATALOG_DELIMITER` (imported): estate ids are `annotations$<organisation>$<table>`.
# A `.` here is NOT a separator to the catalog — the id would parse as one root-level segment, landing the table at the
# catalog ROOT while FGA authorized creation in `namespace:<target>`, so the authorization object and the created object
# would diverge.
def table_id_for(project: AnnotationProject, publish_id: str, namespace: str) -> str:
    """The published table's id — DETERMINISTIC in the publish token, which is what makes every write of it idempotent
    on retry.

    The token, not the slug alone: two publishes of the same project (a republish after `reopen`, or one abandoned) are
    two datasets and must not collide. The namespace is the organisation's; the slug is carried for human legibility only.
    """
    return f"{namespace}{CATALOG_DELIMITER}{project.slug}_{publish_id[:12]}"


def run_id_of(publish_id: str) -> str:
    """The publish's run id: its token as the UUID the catalog Context names a run by."""
    return str(uuid.UUID(hex=publish_id))


def write_key(publish_id: str, step: str) -> str:
    """The ``Idempotency-Key`` of one write of a publish: derived from its token and the step, so every run of the
    publish sends that write under the same key, and no two writes share one."""
    return str(uuid.uuid5(uuid.UUID(hex=publish_id), step))


def _run_rule_refusal(namespace: str, uncaptured: int, outside: int) -> str:
    """Why a namespace under the run rule refuses this publish, naming only the causes that hold and the remedy each has:
    an item source with no captured version is sent again; a table outside the lakehouse can never be named, so only a
    target that declares no run rule takes it."""
    causes = []
    if uncaptured:
        causes.append(f"{uncaptured} of this project's item sources recorded no version of a catalog table (send those items again from their dataset)")
    if outside:
        verb = "is a table" if outside == 1 else "are tables"
        causes.append(f"{outside} of this project's item sources {verb} outside the lakehouse, which no lakehouse write can name")
    if not causes:
        causes.append("none of this project's items named a table")
    return (
        f"{namespace} requires every write to name the tables it was made from, and {'; '.join(causes)}: "
        "the deployment's publish target (ANNOTATOR_PUBLISH_WAREHOUSE) must not require a run for such a project"
    )


class CannotGoOn(PublishRefusal):
    """A publish that cannot go on as it was, whose words name the ways on themselves."""


class LostLease(Exception):
    """This run no longer holds its project's publish lease: another run drives the publish now, so this one stops
    without recording anything."""


async def run_publish(
    *,
    store: AnnotatorStore,
    project_id: str,
    publisher: Publisher,
    namespace: str,
    subject: str,
    batch_bytes: int,
    key_trusted_seconds: float,
    renew: Callable[[], Awaitable[None]] | None = None,
    owner: str | None = None,
) -> PublishOutcome:
    """Run the saga to completion, or fire `publish_failed` saying what stands and re-raise.

    Safe to call again after any crash, and safe beside a second run of the same publish: every step converges on the
    same `pending_publish_id`. ``renew`` extends the run's lease before each step and raises `LostLease` when it holds
    none any more, which ends the run with nothing recorded. ``batch_bytes`` is the byte budget a publish's batches are cut
    to when it first runs (`ANNOTATOR_PUBLISH_BATCH_BYTES`); ``key_trusted_seconds`` how long after a batch was first sent
    its key still answers a resend (`AnnotatorSettings.key_trusted_seconds`).

    Every write the run makes to the project is fenced (``owner``, the lease it claimed under, and the publish it
    started on; `AnnotatorStore` compares both in the statement that writes): once the project moved on or another run
    holds the lease, the run stops having changed nothing (`PublishFenced`), its failure unrecorded, as for `LostLease`.
    """
    project = await store.get_project(project_id)
    if project is None:
        raise PublishRefusal("annotation project does not exist")
    fence = PublishFence(publish_id=project.pending_publish_id, owner=owner)

    async def step(name: str) -> None:
        if renew is not None:
            await renew()
        await _note(store, project_id, fence, name)

    @asynccontextmanager
    async def write_step(name: str) -> AsyncGenerator[Callable[[], Awaitable[None]]]:
        """A step that writes, yielding what its write calls when the lakehouse has it wait: the project says so until the
        write ends, however it does."""
        waited = False

        async def waiting() -> None:
            nonlocal waited
            waited = True
            words = "the lakehouse has not finished an earlier try of this yet, so it is asked again for up to about 20 minutes"
            await _note(store, project_id, fence, f"{name}: {words}")

        await step(name)
        try:
            yield waiting
        finally:
            if waited:
                await _note(store, project_id, fence, name)

    if project.published is not None:
        # A retry that got all the way through last time. A crash between recording the publish and
        # `publish_succeeded` leaves the record set while the project is still `publishing`, which has no principal
        # edge out: converge the state first, or the project is stranded there. A lineage the crash left unread is read.
        record = project.published
        if project.state is ProjectState.PUBLISHING:
            if record.lineage is None:
                await _read_lineage(store, project_id, fence, publisher, record, renew)
            await _converge(store, project_id, fence, "publish_succeeded", subject)
        return PublishOutcome(
            project_id=project.project_id,
            publish_id=record.publish_id,
            table_id=record.table_id,
            version=record.version,
            rows=0,
            shapes=0,
            already_published=True,
        )

    if project.state is not ProjectState.PUBLISHING:
        raise PublishRefusal(f"project {project.project_id} is {project.state}, not publishing — the saga runs only after the publish transition")
    publish_id = project.pending_publish_id
    published_at = project.pending_publish_at

    try:
        # Inside the try, unlike the two refusals above: this one describes a project that IS publishing, and
        # `publish_failed` is its only exit and a resting state from which it can be published again.
        if not publish_id or published_at is None:
            # The `publish` transition mints both. Guessing a token here would defeat the idempotency argument.
            raise PublishRefusal(f"project {project.project_id} is publishing but carries no publish token or instant — refusing to mint one here")

        await step("reading tasks")
        material = await store.publish_material(project_id)

        await step("building plan")
        # Every task's shapes, up to 10,000 each: built in a thread, so the loop keeps serving while it runs.
        plan = await asyncio.to_thread(build_plan, project, material, publish_id=publish_id, published_at=published_at)
        table_id = table_id_for(project, publish_id, namespace)
        # Cut off the loop too: measured 2026-11-30, 2.3 s for a million rows (50,000 items of 20 shapes; build_plan 5.3 s).
        bounds = await asyncio.to_thread(batch_bounds, plan.rows, batch_bytes)
        planned = [PublishBatch(index=i, start=start, end=end) for i, (start, end) in enumerate(bounds)]
        if renew is not None:
            await renew()
        writes = await store.plan_publish(project_id, fence, PublishWrites(table_id=table_id, batches=len(planned), rows=len(plan.rows), planned=planned))
        _require_the_plan_it_started(writes, plan, table_id)
        run = await _judged_run(plan, publisher, namespace, publish_id)

        async with write_step(f"preparing namespace {namespace}") as waiting:
            await publisher.create_namespace(namespace, key=write_key(publish_id, f"namespace:{namespace}"), renew=renew, waiting=waiting)

        metadata = table_metadata(project, plan, batches=writes.batches)
        versions = {batch.index: batch.version for batch in writes.written}
        written = 0
        for batch in writes.planned:
            if batch.index in versions:
                continue
            async with write_step(f"writing batch {batch.index + 1} of {writes.batches} to {table_id}") as waiting:
                versions[batch.index] = await _write(
                    store,
                    publisher,
                    plan,
                    writes,
                    batch,
                    fence=fence,
                    metadata=metadata,
                    run=run,
                    key_trusted_seconds=key_trusted_seconds,
                    renew=renew,
                    waiting=waiting,
                )
            written += 1

        await step("recording publish")
        ordered = [versions[index] for index in range(writes.batches)]
        record = await store.record_publish(
            project_id,
            fence,
            PublishRecord(
                table_id=table_id,
                namespace=namespace,
                version=max(v for v in ordered if v is not None),
                publish_id=publish_id,
                published_at=published_at,
                published_by=subject,
                rows=len(plan.rows),
                versions=[v for v in ordered if v is not None],
                inputs=sorted({table for table, _version in run.inputs}),
            ),
        )
        await step("reading the lineage back")
        await _read_lineage(store, project_id, fence, publisher, record, renew)
        await _converge(store, project_id, fence, "publish_succeeded", subject)
        return PublishOutcome(
            project_id=project.project_id,
            publish_id=publish_id,
            table_id=record.table_id,
            version=record.version,
            rows=len(plan.rows),
            shapes=plan.shape_count,
            batches_written=written,
        )
    except (LostLease, PublishFenced):
        # Another run holds the publish, or it moved on: what is left is not this run's, and recording a failure would
        # undo that work.
        logger.info("publish of project %s (token %s) is driven by another run now; this one stops", project.project_id, publish_id)
        raise
    except Exception as exc:
        # The log comes FIRST and the recording is itself guarded: a failure while recording the failure must not
        # replace the original exception, or the operator is shown the second-order error and the cause is never logged.
        logger.exception("publish saga failed for project %s (token %s)", project.project_id, publish_id)
        try:
            await _converge(store, project_id, fence, "publish_failed", subject, error=await _failure(store, project_id, exc))
        except PublishFenced:
            logger.info("the failed run of project %s no longer drives its publish; its failure is not recorded", project.project_id)
        except Exception:
            logger.exception("could not record the publish failure for project %s — the original error stands", project.project_id)
        raise


async def _judged_run(plan: PublishPlan, publisher: Publisher, namespace: str, publish_id: str) -> PublishRun:
    """The run every write names, refused before anything is written when the catalog could not take it (§7.2): every
    captured lakehouse (table, version) is an input and none is fabricated; more than one run may name, an input the
    workbench may not read, or, under the run rule, any item that captured none, refuses the publish."""
    inputs = publish_inputs(plan, publisher.lakehouse)
    if len(inputs.tables) > MAX_INPUTS:
        raise PublishRefusal(
            f"the project's items came from {len(inputs.tables)} table versions, and one publish names at most {MAX_INPUTS} inputs: split the items across projects"
        )
    if (inputs.uncaptured or inputs.outside or not inputs.tables) and await publisher.requires_run(namespace):
        raise PublishRefusal(_run_rule_refusal(namespace, inputs.uncaptured, inputs.outside))
    if unreadable := await publisher.unreadable(sorted({table for table, _version in inputs.tables})):
        raise PublishRefusal(
            f"the lakehouse refuses a write that names a table its writer may not read, and the workbench may not read {', '.join(unreadable)}, "
            "which this project's items were read from: grant the workbench's service identity reader on them, then publish again"
        )
    return PublishRun(run_id=run_id_of(publish_id), inputs=inputs.tables)


#: The way out of a publish that cannot be resumed, which a refusal names.
ABANDON = "abandon this publish on the Publish screen (what it wrote stays, named on the project) and publish again"


def _require_the_plan_it_started(writes: PublishWrites, plan: PublishPlan, table_id: str) -> None:
    """Refuse a resumed publish whose rows are not the ones its batches were planned over.

    Raises:
        CannotGoOn: The planned batches do not cover the plan's rows, or name another table.
    """
    covered = [(batch.start, batch.end) for batch in writes.planned]
    contiguous = bool(covered) and covered[0][0] == 0 and all(a[1] == b[0] for a, b in itertools.pairwise(covered))
    if writes.table_id != table_id or writes.rows != len(plan.rows) or not contiguous or covered[-1][1] != len(plan.rows):
        raise CannotGoOn(
            f"this publish was planned as {writes.rows} rows into {writes.table_id}, and its project now builds {len(plan.rows)} into {table_id}: {ABANDON}"
        )


def not_taken(what: str, exc: Exception) -> CannotGoOn:
    """The failure of a write the lakehouse still answered with an earlier request's key after every wait, and that did
    not land. The one answer stands for a request it still settles, which a later publish goes on from, and for one whose
    outcome it can never tell, which only a new publish gets past; its own words say which."""
    return CannotGoOn(f"the lakehouse did not take {what}: {exc}. Publish again in a while, in case it only needed longer. If it says the same then, {ABANDON}")


async def _landed(publisher: Publisher, writes: PublishWrites, batch: PublishBatch) -> int | None:
    """The table's version where it holds ``batch``, None where it holds only the rows before it, by its count of rows.

    Raises:
        CannotGoOn: It holds neither count.
    """
    stands = await publisher.table_rows(writes.table_id)
    held = stands[1] if stands is not None else 0
    if stands is not None and held == batch.end:
        logger.info(
            "batch %d of %d was never answered, and %s holds its rows at version %d: recorded as written",
            batch.index + 1,
            writes.batches,
            writes.table_id,
            stands[0],
        )
        return stands[0]
    if held != batch.start:
        raise CannotGoOn(
            f"whether batch {batch.index + 1} was written cannot be told by its key, and {writes.table_id} holds {held} rows, "
            f"neither the {batch.start} before it nor the {batch.end} after it: {ABANDON}"
        )
    return None


async def _write(
    store: AnnotatorStore,
    publisher: Publisher,
    plan: PublishPlan,
    writes: PublishWrites,
    batch: PublishBatch,
    *,
    fence: PublishFence,
    metadata: dict[str, str],
    run: PublishRun,
    key_trusted_seconds: float,
    renew: Callable[[], Awaitable[None]] | None,
    waiting: Callable[[], Awaitable[None]],
) -> int:
    """Write one planned batch: recorded with its body's digest before it is sent, sent under its key, its version
    recorded. Where the key cannot tell whether the batch landed, the table is read, and holds either the rows before the
    batch or the rows after it: before a batch first sent longer ago than its key is trusted is resent, and once the
    lakehouse has answered through every wait that an earlier request under the key has not finished.

    Raises:
        PublishRefusal: The batch is past the catalog's cap.
        CannotGoOn: It encodes to other bytes than were first sent under its key, the table holds neither count of rows
            the batch would leave it at, or the lakehouse did not take it after every wait.
    """
    body = await asyncio.to_thread(encode_batch, plan.rows[batch.start : batch.end], metadata)
    if len(body) > CATALOG_BODY_CAP:
        raise PublishRefusal(f"batch {batch.index + 1} holds a row too large for one write ({len(body)} bytes; the catalog takes at most {CATALOG_BODY_CAP})")
    digest = hashlib.sha256(body).hexdigest()
    first, age = await store.intend_batch(plan.project_id, fence, batch.index, digest)
    if first.digest != digest:
        raise CannotGoOn(
            f"batch {batch.index + 1} of {writes.batches} encodes to other bytes than were first sent under its key, which the catalog refuses: {ABANDON}"
        )
    version = await _landed(publisher, writes, batch) if age > key_trusted_seconds else None
    if version is None:
        key = write_key(plan.publish_id, f"batch:{batch.index}")
        try:
            version = await publisher.write_batch(writes.table_id, body, create=batch.index == 0, key=key, run=run, renew=renew, waiting=waiting)
        except KeyInFlightError as exc:
            version = await _landed(publisher, writes, batch)
            if version is None:
                raise not_taken(f"batch {batch.index + 1} of {writes.batches}", exc) from exc
    await store.record_batch(plan.project_id, fence, batch.index, version)
    return version


async def _failure(store: AnnotatorStore, project_id: str, exc: Exception) -> str:
    """The failure as a person reads it: its cause, and what stands in the lakehouse."""
    try:
        project = await store.get_project(project_id)
    except Exception:
        logger.debug("could not read what the failed publish wrote", exc_info=True)
        return str(exc)
    if project is None or project.pending_writes is None:
        return str(exc)
    if isinstance(exc, CannotGoOn):
        return f"{exc} ({project.pending_writes.standing()})"
    return f"{exc} ({project.pending_writes.standing()}; publishing again writes the rest, and abandoning the publish starts a new table)"


async def _read_lineage(
    store: AnnotatorStore, project_id: str, fence: PublishFence, publisher: Publisher, record: PublishRecord, renew: Callable[[], Awaitable[None]] | None
) -> None:
    """Read back what the lakehouse's lineage holds of each version the publish wrote, and keep it on the record.

    Only a write that made a version is recorded by the lakehouse (an ``ExistOk`` create of a table that holds one commits
    nothing), so the versions read are the ones each batch's own write answered, never one a converging create met. A
    read that fails leaves the publish published, with the reason kept: the table is written either way.
    """
    run_id = run_id_of(record.publish_id)
    problems: list[str] = []
    inputs: set[str] = set()
    try:
        for version in record.versions:
            if renew is not None:
                await renew()
            held = await publisher.provenance(record.table_id, version)
            if held is None:
                problems.append(f"version {version} has no provenance recorded")
                continue
            if held.run_id is None or uuid.UUID(held.run_id) != uuid.UUID(run_id):
                problems.append(f"version {version} is recorded under run {held.run_id}, not {run_id}")
            if missing := sorted(set(record.inputs) - set(held.inputs)):
                hidden = "" if held.complete else ", and the lakehouse hides some of its inputs from the workbench"
                problems.append(f"version {version} records no input {', '.join(missing)}{hidden}")
            inputs.update(held.inputs)
    except LostLease:
        raise
    except Exception as exc:
        logger.warning("could not read the lineage of publish %s back", record.publish_id, exc_info=True)
        problems.append(f"the lineage could not be read: {exc}")
    lineage = PublishLineage(
        read_at=datetime.now(UTC),
        run_id=run_id,
        versions=list(record.versions),
        inputs=sorted(inputs),
        holds=not problems,
        problem="; ".join(problems) or None,
    )
    try:
        await store.record_lineage(project_id, fence, lineage)
    except PublishFenced:
        raise
    except Exception:
        logger.warning("could not keep the lineage of publish %s", record.publish_id, exc_info=True)


async def _note(store: AnnotatorStore, project_id: str, fence: PublishFence, step: str) -> None:
    """Narrate the saga's current step onto the project — A4's "not just a spinner".

    Best-effort by contract: progress is telemetry for a watching human, and a narration failure must never fail a
    publish. A fenced note is not a failure to narrate: the run no longer drives the publish, and stops."""
    try:
        await store.note_progress(project_id, fence, step)
    except PublishFenced:
        raise
    except Exception:
        logger.debug("could not record publish progress %r", step, exc_info=True)


async def _converge(store: AnnotatorStore, project_id: str, fence: PublishFence, event: str, subject: str, *, error: str | None = None) -> None:
    """Fire a terminal transition, tolerating the case where a previous attempt already fired it.

    `IllegalTransition` here means the project is ALREADY in the state we were driving it to, which
    is convergence, not failure. Anything else is a real problem and propagates.
    """
    try:
        await store.fire_project(project_id, event=event, actor=subject, error=error, fence=fence)
    except IllegalTransition:
        logger.info("project already in the target state for %s — converged", event)
