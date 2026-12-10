"""The publish saga — every crash point, replayed, on the real state store.

`docs/OPERATORS.md` §4 permits skipping a workflow engine ONLY for paths that are token-keyed idempotent. That is a
claim about this code, so it is tested as one: the saga is run, killed after a step, and run again, and the assertion
is always the same — one table, one publish record, one logical publish.

The project and its tasks are rows in a PostgreSQL database of the test's own; the catalog is the one collaborator
stood in for (`_Publisher`), with the contract the real one keeps: a create is idempotent on the table id.
"""

from __future__ import annotations

import asyncio
import re
import threading
import time
from collections.abc import AsyncGenerator, Iterator
from pathlib import Path
from typing import Any

import lance
import numpy as np
import psycopg
import pyarrow as pa
import pycocotools.mask as coco
import pytest
import pytest_asyncio
from lance_namespace import CreateNamespaceRequest

from annotator.core.config import AnnotatorSettings, get_annotator_settings
from annotator.projects import lakehouse as lakehouse_module
from annotator.projects import saga
from annotator.projects.label_format import FORMAT_VERSION_KEY, LABEL_FORMAT_VERSION
from annotator.projects.lakehouse import CatalogPublisher, PublishRunner
from annotator.projects.models import AnnotationProject, ProjectState, PublishFence, PublishRecord, Shape, Task, TaskState
from annotator.projects.publish import PublishRefusal, build_plan, row_bytes
from annotator.projects.saga import PublishRun, VersionProvenance, run_id_of, run_publish, table_id_for
from annotator.state.store import AnnotatorStore
from tests.identity import ServiceAccountIssuer
from tests.stand_in_lakehouse import StandInLakehouse, stand_in_lakehouse
from workbench.exceptions import ServiceUnavailableError, ValidationError
from workbench.governed.token_exchange import ServiceToken
from workbench.lancekit import catalog as catalog_module
from workbench.lancekit.catalog import CommitOutcomeUnknownError, connect_catalog


TARGET = "annotations$acme"
#: The byte budget a publish's batches are cut to: every project here fits one batch.
BATCH_BYTES = 16 * 1024 * 1024
#: How long after a batch was first sent its key answers a resend: the default's, 23 h.
KEY_TRUSTED = 82_800.0


@pytest_asyncio.fixture
async def store(state_settings: AnnotatorSettings) -> AsyncGenerator[AnnotatorStore]:
    opened = await AnnotatorStore.open(state_settings)
    yield opened
    await opened.close()


#: A lakehouse table and a table of an annotatable source outside it, as a send stamps them (`<source>~<id>`).
PAGES, SURVEY = "lake~acme$media$pages", "archive~field$survey$chunks"


class _Publisher:
    """A catalog that behaves like the real one must: each write is idempotent by its key."""

    #: The lakehouse source it writes to: only that source's tables are inputs.
    lakehouse = "lake"

    def __init__(self, fail_on: str | None = None, *, run_rule: bool = False) -> None:
        self.tables: dict[str, int] = {}
        self.creates = 0
        self.keys: set[str] = set()
        self.inputs: list[tuple[str, int]] | None = None
        self.fail_on = fail_on
        #: Whether the target namespace declares the run rule, as the catalog would answer.
        self.run_rule = run_rule
        #: The tables the writing identity may not read.
        self.unreadable_tables: set[str] = set()

    async def requires_run(self, namespace: str) -> bool:
        return self.run_rule

    async def unreadable(self, tables: list[str]) -> list[str]:
        return [table for table in tables if table in self.unreadable_tables]

    async def create_namespace(self, namespace: str, *, key: str, renew: Any = None) -> None:  # noqa: ANN401 - the protocol's renew
        return None

    async def write_batch(self, table_id: str, body: bytes, *, create: bool, key: str, run: PublishRun, renew: Any = None) -> int:  # noqa: ANN401
        self.inputs = run.inputs
        if self.fail_on == "create":
            raise RuntimeError("catalog unreachable")
        if key not in self.keys:
            # The contract the saga relies on: a write under a key it was already answered for commits nothing.
            self.keys.add(key)
            self.creates += 1
            self.tables[table_id] = self.tables.get(table_id, 6) + 1
        self.rows = pa.ipc.open_stream(body).read_all().to_pylist()
        self.run_id = run.run_id
        if self.fail_on == "after-create":
            raise RuntimeError("the create committed and its answer was lost")
        return self.tables[table_id]

    async def provenance(self, table_id: str, version: int) -> VersionProvenance | None:
        return VersionProvenance(version=version, run_id=self.run_id, inputs=[table for table, _ in self.inputs or []])

    async def table_rows(self, table_id: str) -> tuple[int, int] | None:
        return None


#: The classes the items' shapes take in turn, so a publish of an item a batch writes batches of another class each.
CLASSES = ("seal", "ship")


#: A brush stroke the canvas painted, 12 rows by 20 columns: a diagonal band.
PAINTED = (np.abs(np.mgrid[0:12, 0:20][0] * 20 - np.mgrid[0:12, 0:20][1] * 12) < 60).astype(np.uint8)


def _painted_mask() -> Shape:
    """The stroke as the draft holds it: its run lengths in COCO's compressed string, over its box."""
    counts = coco.encode(np.asfortranarray(PAINTED))["counts"].decode()
    return Shape(shape_id="ink", shape_type="mask", x=3.0, y=4.0, width=20.0, height=12.0, label="ink", mask=counts, mask_height=12, mask_width=20)


async def _publishing(
    store: AnnotatorStore, *tasks: tuple[str, TaskState, int, str | None, int | None], publish: bool = True, masked: str | None = None
) -> str:
    """A project whose tasks are `(id, terminal state, shapes drawn, captured table, captured version)`, frozen and
    taken through the `publish` transition, as a person drives it, the shapes of each item of the next of `CLASSES`; the
    item ``masked`` names also holds a painted mask."""
    project = AnnotationProject(tenant="acme", slug="vasa", state=ProjectState.LABELING)
    await store.create_project(project)
    await store.send_tasks(
        project.project_id,
        [
            Task.model_validate(
                {
                    "task_id": task_id,
                    "project_id": project.project_id,
                    "source": {"kind": "chunks", "keys": [task_id], "where": table or "lake~acme$notes", "table": table, "dataset_version": version},
                    "media": {"kind": "image"},
                }
            )
            for task_id, _state, _shapes, table, version in tasks
        ],
    )
    for n, (task_id, state, shapes, _table, _version) in enumerate(tasks):
        await store.fire_task(task_id, event="claim", actor="gina")
        if shapes:
            drawn = [Shape(shape_type="bbox", x=1.0, y=1.0, width=1.0, height=1.0, label=CLASSES[n % len(CLASSES)]) for _ in range(shapes)]
            if task_id == masked:
                drawn.append(_painted_mask())
            await store.change_draft(task_id, author="gina", change=lambda _current, _now, drawn=drawn: (drawn, []), base_revision=0)
        if state is TaskState.SKIPPED:
            await store.fire_task(task_id, event="skip", actor="gina")
        else:
            await store.fire_task(task_id, event="submit", actor="gina")
            await store.fire_task(task_id, event="accept", actor="carol")
    await store.fire_project(project.project_id, event="freeze", actor="meg")
    if publish:
        await store.fire_project(project.project_id, event="publish", actor="henry", target_namespace=TARGET)
    return project.project_id


async def _run(store: AnnotatorStore, project_id: str, publisher: _Publisher) -> Any:
    return await run_publish(
        store=store, project_id=project_id, publisher=publisher, namespace=TARGET, subject="henry", batch_bytes=BATCH_BYTES, key_trusted_seconds=KEY_TRUSTED
    )


async def _state(store: AnnotatorStore, project_id: str) -> AnnotationProject:
    project = await store.get_project(project_id)
    assert project is not None
    return project


ONE_ACCEPTED = ("t0", TaskState.ACCEPTED, 1, None, None)


# --------------------------------------------------------------------------------------------------
# The happy path
# --------------------------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_publish_creates_one_table_and_records_it(store: AnnotatorStore) -> None:
    project_id = await _publishing(store, ("t0", TaskState.ACCEPTED, 2, None, None), ("t1", TaskState.SKIPPED, 0, None, None))
    publisher = _Publisher()

    out = await _run(store, project_id, publisher)

    project = await _state(store, project_id)
    assert (out.shapes, out.rows) == (2, 3)  # 2 shapes + 1 skip sentinel
    assert publisher.creates == 1
    assert (project.state, project.publish_progress, project.publish_progress_at) == (ProjectState.PUBLISHED, None, None)
    assert project.published is not None and run_id_of(project.published.publish_id) == run_id_of(project.pending_publish_id or "") == publisher.run_id


@pytest.mark.asyncio
async def test_the_saga_narrates_its_steps_in_order_so_a_publish_is_not_just_a_spinner(store: AnnotatorStore, monkeypatch: pytest.MonkeyPatch) -> None:
    """A4: a watching human sees WHERE the publish is. The steps reach the project in execution order, named after the
    real work; the project shows the step running now."""
    project_id = await _publishing(store, ONE_ACCEPTED)
    steps: list[str] = []
    recorded = store.note_progress

    async def note(project: str, fence: PublishFence, step: str) -> None:
        steps.append(step)
        await recorded(project, fence, step)

    monkeypatch.setattr(store, "note_progress", note)

    await _run(store, project_id, _Publisher())

    assert steps[:3] == ["reading tasks", "building plan", "preparing namespace annotations$acme"]
    assert steps[3].startswith("writing batch 1 of 1 to annotations$acme$vasa_")
    assert steps[4:] == ["recording publish", "reading the lineage back"]


@pytest.mark.asyncio
async def test_the_saga_builds_its_plan_off_the_loop(store: AnnotatorStore, monkeypatch: pytest.MonkeyPatch) -> None:
    """A plan is every task's shapes, up to 10,000 each: built on the event loop it would freeze every request and the
    probes. The build here goes on only once a coroutine on the loop releases it, so it is released only off the loop."""
    project_id = await _publishing(store, ONE_ACCEPTED)
    released: list[bool] = []
    gate = threading.Event()
    build = saga.build_plan

    def _slow_build(*args: Any, **kwargs: Any) -> Any:  # noqa: ANN401 - stands in for the real build, whatever it returns
        released.append(gate.wait(timeout=5))
        return build(*args, **kwargs)

    monkeypatch.setattr(saga, "build_plan", _slow_build)

    async def _release() -> None:
        await asyncio.sleep(0.05)
        gate.set()

    await asyncio.gather(_run(store, project_id, _Publisher()), _release())

    assert released == [True], "the publish plan was built ON the event loop"
    assert (await _state(store, project_id)).state is ProjectState.PUBLISHED


@pytest.mark.asyncio
async def test_the_saga_encodes_its_batches_off_the_loop(store: AnnotatorStore, monkeypatch: pytest.MonkeyPatch) -> None:
    """A batch is up to its byte budget of rows: encoded on the event loop it would freeze every request and the probes.
    The encode here goes on only once a coroutine on the loop releases it, so it is released only off the loop."""
    project_id = await _publishing(store, ONE_ACCEPTED)
    released: list[bool] = []
    gate = threading.Event()
    encode = saga.encode_batch

    def _slow_encode(*args: Any, **kwargs: Any) -> bytes:  # noqa: ANN401 - stands in for the real encode
        released.append(gate.wait(timeout=5))
        return encode(*args, **kwargs)

    monkeypatch.setattr(saga, "encode_batch", _slow_encode)

    async def _release() -> None:
        await asyncio.sleep(0.05)
        gate.set()

    await asyncio.gather(_run(store, project_id, _Publisher()), _release())

    assert released == [True], "a publish batch was encoded ON the event loop"


@pytest.mark.asyncio
async def test_a_narration_failure_does_not_fail_the_publish(store: AnnotatorStore, monkeypatch: pytest.MonkeyPatch) -> None:
    """Progress is telemetry, not a step: a note the store refuses must not turn a working publish into a failed one."""
    project_id = await _publishing(store, ONE_ACCEPTED)

    async def refuse(_project: str, _fence: PublishFence, _step: str) -> None:
        raise RuntimeError("note refused")

    monkeypatch.setattr(store, "note_progress", refuse)

    out = await _run(store, project_id, _Publisher())

    assert out.rows == 1
    assert (await _state(store, project_id)).state is ProjectState.PUBLISHED


def test_the_table_id_is_derived_from_the_token_not_the_slug_alone() -> None:
    """Two publishes of one project (a republish after `reopen`) are two datasets. A slug-only id
    would collide and silently overwrite the first."""
    p = AnnotationProject(project_id="p1", tenant="acme", slug="vasa")
    a = table_id_for(p, "aaaaaaaaaaaaaaaa", TARGET)
    b = table_id_for(p, "bbbbbbbbbbbbbbbb", TARGET)

    assert a != b
    assert a.startswith("annotations$acme$vasa_")
    assert table_id_for(p, "aaaaaaaaaaaaaaaa", TARGET) == a, "the id must be deterministic in the token"


# --------------------------------------------------------------------------------------------------
# Crash and retry — the claim OPERATORS.md §4 requires
# --------------------------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_crash_after_create_retries_onto_the_same_table(store: AnnotatorStore) -> None:
    """The saga's only non-idempotent step, made idempotent by key: the retry the door fires reuses the token, so a
    second attempt does not create a second table."""
    project_id = await _publishing(store, ONE_ACCEPTED)
    publisher = _Publisher(fail_on="after-create")

    with pytest.raises(RuntimeError):
        await _run(store, project_id, publisher)
    failed = await _state(store, project_id)
    await store.fire_project(project_id, event="publish", actor="henry", target_namespace=TARGET)
    publisher.fail_on = None
    out = await _run(store, project_id, publisher)

    assert failed.state is ProjectState.PUBLISH_FAILED
    assert list(publisher.tables) == [out.table_id], "the retry created a SECOND table — the token was not reused"
    assert (await _state(store, project_id)).state is ProjectState.PUBLISHED


@pytest.mark.asyncio
async def test_a_failure_records_the_reason_and_leaves_a_retryable_state(store: AnnotatorStore) -> None:
    project_id = await _publishing(store, ONE_ACCEPTED)

    with pytest.raises(RuntimeError, match="catalog unreachable"):
        await _run(store, project_id, _Publisher(fail_on="create"))

    project = await _state(store, project_id)
    table = table_id_for(project, project.pending_publish_id or "", TARGET)
    assert (project.state, project.publish_error) == (
        ProjectState.PUBLISH_FAILED,
        f"catalog unreachable (nothing was written to {table} yet; publishing again writes the rest, and abandoning the publish starts a new table)",
    )
    assert project.publish_progress == f"writing batch 1 of 1 to {table}", "the failed step must stay named"


@pytest.mark.asyncio
async def test_running_the_saga_again_after_success_converges_instead_of_republishing(store: AnnotatorStore) -> None:
    """A second start of one publish must not produce a second dataset for it."""
    project_id = await _publishing(store, ONE_ACCEPTED)
    publisher = _Publisher()
    first = await _run(store, project_id, publisher)

    second = await _run(store, project_id, publisher)

    assert second.already_published is True
    assert second.table_id == first.table_id
    assert publisher.creates == 1, "a replay republished the project"


@pytest.mark.asyncio
async def test_a_crash_between_record_and_succeeded_does_not_strand_the_project(store: AnnotatorStore) -> None:
    """`record_publish` lands, then the process dies before `publish_succeeded`: the project is `publishing` WITH a
    publish record, and `publishing` has no principal edge out. The next run converges the state before reporting."""
    project_id = await _publishing(store, ONE_ACCEPTED)
    pending = await _state(store, project_id)
    assert pending.pending_publish_id is not None and pending.pending_publish_at is not None
    await store.record_publish(
        project_id,
        PublishFence(publish_id=pending.pending_publish_id),
        PublishRecord(
            table_id=table_id_for(pending, pending.pending_publish_id, TARGET),
            namespace=TARGET,
            version=7,
            publish_id=pending.pending_publish_id,
            published_at=pending.pending_publish_at,
            published_by="henry",
        ),
    )
    publisher = _Publisher()

    out = await _run(store, project_id, publisher)

    assert out.already_published is True
    assert (await _state(store, project_id)).state is ProjectState.PUBLISHED, "the run left the project stranded in publishing"
    assert publisher.creates == 0, "the run republished"


@pytest.mark.asyncio
async def test_a_failure_while_recording_the_failure_keeps_the_original_error(store: AnnotatorStore, monkeypatch: pytest.MonkeyPatch) -> None:
    """Otherwise the operator is shown the store's error instead of the one that broke the publish."""
    project_id = await _publishing(store, ONE_ACCEPTED)
    fire = store.fire_project

    async def wedged(project: str, *, event: str, **kwargs: Any) -> AnnotationProject:
        if event == "publish_failed":
            raise RuntimeError("the store is unreachable too")
        return await fire(project, event=event, **kwargs)

    monkeypatch.setattr(store, "fire_project", wedged)

    with pytest.raises(RuntimeError, match="catalog unreachable"):
        await _run(store, project_id, _Publisher(fail_on="create"))


# --------------------------------------------------------------------------------------------------
# Preconditions on the saga itself
# --------------------------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_the_saga_refuses_to_run_outside_publishing(store: AnnotatorStore) -> None:
    project_id = await _publishing(store, ONE_ACCEPTED, publish=False)

    with pytest.raises(PublishRefusal, match="not publishing"):
        await _run(store, project_id, _Publisher())

    assert (await _state(store, project_id)).state is ProjectState.FROZEN


@pytest.mark.asyncio
async def test_a_missing_token_stops_rather_than_minting_one(store: AnnotatorStore) -> None:
    """Inventing a token here would defeat the idempotency argument: a retry would mint a different one and create a
    second table. A publishing project that carries none is refused, and the refusal is recorded."""
    project = AnnotationProject(tenant="acme", slug="vasa", state=ProjectState.PUBLISHING)
    await store.create_project(project)
    publisher = _Publisher()

    with pytest.raises(PublishRefusal, match="no publish token"):
        await _run(store, project.project_id, publisher)

    assert publisher.creates == 0
    assert (await _state(store, project.project_id)).state is ProjectState.PUBLISH_FAILED


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("run_rule", "sources", "unreadable", "refusal"),
    [
        pytest.param(True, [(PAGES, 24), (None, None)], set(), "annotations$acme requires every write to name the tables", id="uncaptured-under-the-run-rule"),
        pytest.param(False, [(PAGES, 24), (None, None)], set(), None, id="uncaptured-with-no-run-rule"),
        pytest.param(
            True,
            [(PAGES, 24), (SURVEY, 3)],
            set(),
            "annotations$acme requires every write to name the tables it was made from, and 1 of this project's item sources is a table"
            " outside the lakehouse, which no lakehouse write can name: the deployment's publish target (ANNOTATOR_PUBLISH_WAREHOUSE) must not"
            " require a run for such a project",
            id="outside-the-lakehouse-under-the-run-rule",
        ),
        pytest.param(False, [(PAGES, 24), (SURVEY, 3)], set(), None, id="outside-the-lakehouse-with-no-run-rule"),
        pytest.param(
            False, [(f"lake~acme$media$t{i}", 1) for i in range(65)], set(), "one publish names at most 64 inputs", id="more-inputs-than-one-run-names"
        ),
        pytest.param(
            False,
            [(PAGES, 24)],
            {PAGES},
            "the workbench may not read lake~acme$media$pages, which this project's items were read from",
            id="an-input-the-workbench-may-not-read",
        ),
    ],
)
async def test_a_publish_the_catalog_could_not_take_fails_before_it_writes(
    store: AnnotatorStore, run_rule: bool, sources: list[tuple[str | None, int | None]], unreadable: set[str], refusal: str | None
) -> None:
    """Every item's input is named or the run rule cannot be met, and the publish says so in plain words before any
    table is created; with no run rule an uncaptured item, or one read from a table outside the lakehouse, publishes and
    names no input. An input the workbench may not read is never dropped from the run: the lakehouse would refuse the
    write, so the publish refuses first, naming it."""
    project_id = await _publishing(store, *((f"t{i:02d}", TaskState.ACCEPTED, 1, table, version) for i, (table, version) in enumerate(sources)))
    publisher = _Publisher(run_rule=run_rule)
    publisher.unreadable_tables = unreadable

    if refusal is None:
        await _run(store, project_id, publisher)
    else:
        with pytest.raises(PublishRefusal, match=re.escape(refusal)):
            await _run(store, project_id, publisher)

    project = await _state(store, project_id)
    assert publisher.creates == (1 if refusal is None else 0)
    assert publisher.inputs == ([(PAGES, 24)] if refusal is None else None)
    assert project.state is (ProjectState.PUBLISHED if refusal is None else ProjectState.PUBLISH_FAILED)
    if refusal is not None:
        assert project.publish_error is not None and refusal in project.publish_error


# --------------------------------------------------------------------------------------------------
# The publish lease: who drives a publish, in any replica
# --------------------------------------------------------------------------------------------------


class _HeldPublisher(_Publisher):
    """A catalog whose create does not answer until the test lets it: a run is then mid-publish, holding its lease and
    no connection."""

    def __init__(self) -> None:
        super().__init__()
        self.entered = asyncio.Event()
        self.answer = asyncio.Event()
        self.in_create = 0
        self.most_in_create = 0

    async def write_batch(self, table_id: str, body: bytes, *, create: bool, key: str, run: PublishRun, renew: Any = None) -> int:  # noqa: ANN401
        self.in_create += 1
        self.most_in_create = max(self.most_in_create, self.in_create)
        self.entered.set()
        try:
            await self.answer.wait()
        finally:
            self.in_create -= 1
        return await super().write_batch(table_id, body, create=create, key=key, run=run, renew=renew)


def _runner(store: AnnotatorStore, publisher: _Publisher, *, lease_seconds: int = 300, concurrency: int = 2, heartbeat: float | None = None) -> PublishRunner:
    return PublishRunner(
        store,
        None,
        lease_seconds=lease_seconds,
        redrive_seconds=30,
        concurrency=concurrency,
        publisher_for=lambda _subject: publisher,
        heartbeat_seconds=heartbeat,
    )


async def _until(condition: Any, what: str, seconds: float = 10) -> None:
    deadline = time.monotonic() + seconds
    while not await condition():
        assert time.monotonic() < deadline, what
        await asyncio.sleep(0.05)


@pytest.mark.asyncio
async def test_a_publish_whose_run_stopped_is_finished_by_another_runner_and_the_late_run_records_nothing(store: AnnotatorStore) -> None:
    """A run that stops renewing (its process hung or died) loses its lease at the expiry, and another runner's sweep
    claims the publish and finishes it, with no restart. When the stalled run wakes, its create lands on the same table
    id and its next renewal finds the lease gone, so it stops: one table, one record, and no `publish_failed` over the
    finished publish."""
    project_id = await _publishing(store, ONE_ACCEPTED)
    stalled, finisher = _HeldPublisher(), _Publisher()
    # The stalled run stands for a process that stopped renewing: its heartbeat never beats within the test.
    first, second = _runner(store, stalled, lease_seconds=1, heartbeat=3600), _runner(store, finisher)
    run = first.spawn(project_id)
    await stalled.entered.wait()

    held_while_live = await second.sweep()
    await _until(lambda: second.sweep(), "the lapsed lease was never claimed by the second runner")
    await _until(lambda: _published(store, project_id), "the second runner did not finish the publish")
    stalled.answer.set()
    assert run is not None
    await run

    project = await _state(store, project_id)
    assert held_while_live == []
    assert (project.state, project.publish_error) == (ProjectState.PUBLISHED, None)
    assert project.published is not None and list(finisher.tables) == [project.published.table_id]
    # The stalled create landed after all: on the same table id, which the catalog's `exist_ok` makes the one table.
    assert list(stalled.tables) == list(finisher.tables)


async def _published(store: AnnotatorStore, project_id: str) -> bool:
    return (await _state(store, project_id)).state is ProjectState.PUBLISHED


@pytest.mark.asyncio
async def test_two_runners_sweeping_one_publish_drive_it_once(store: AnnotatorStore) -> None:
    project_id = await _publishing(store, ONE_ACCEPTED)
    publisher = _HeldPublisher()
    first, second = _runner(store, publisher), _runner(store, publisher)

    together = await asyncio.gather(first.sweep(), second.sweep(), first.sweep(), second.sweep())
    await publisher.entered.wait()
    while_live = await asyncio.gather(first.sweep(), second.sweep())
    in_create = publisher.in_create
    publisher.answer.set()
    await _until(lambda: _published(store, project_id), "the publish did not finish")
    await first.close()
    await second.close()

    assert sorted(id_ for claimed in together for id_ in claimed) == [project_id], "two sweeps at one moment both claimed"
    assert while_live == [[], []], "a sweep claimed a publish whose run's lease is live"
    assert (in_create, publisher.most_in_create, publisher.creates) == (1, 1, 1)


@pytest.mark.asyncio
async def test_more_publishes_than_a_runner_takes_leave_the_pool_to_requests(state_settings: AnnotatorSettings) -> None:
    """A runner claims no more publishes than its bound, and a run holds no connection while the catalog takes its time,
    so a pool no larger than the runs in flight still serves every request while each run is mid-publish. (The settings
    keep the pool above the runner's bound; the copy skips that check, so a run that held a connection would leave
    the reads none, and they would wait until the publishes answer, which they do not while the reads are asked.)"""
    small = await AnnotatorStore.open(state_settings.model_copy(update={"state_pool_size": 2}))
    try:
        projects = [await _publishing(small, (f"t{i}", TaskState.ACCEPTED, 1, None, None)) for i in range(5)]
        publisher = _HeldPublisher()
        runner = _runner(small, publisher, concurrency=2)
        claimed = await runner.sweep()
        await _until(lambda: _in_create(publisher, 2), "the claimed runs never reached the catalog")

        reads = [asyncio.ensure_future(small.get_project(p)) for p in projects * 4]
        # A ceiling for a hang, far past any loaded host: the claim is that the reads finish while the runs are held.
        _, waiting = await asyncio.wait(reads, timeout=60)
        held_throughout = publisher.in_create
        publisher.answer.set()
        await runner.close()
    finally:
        await small.close()

    assert len(claimed) == 2
    assert (len(waiting), held_throughout) == (0, 2), "a request waited for a connection a run held while the catalog took its time"
    assert all(read.result() is not None for read in reads)


async def _in_create(publisher: _HeldPublisher, runs: int) -> bool:
    return publisher.in_create == runs


@pytest.mark.asyncio
async def test_a_re_drive_whose_sweep_failed_sweeps_again_and_finishes_the_publish(
    store: AnnotatorStore, state_settings: AnnotatorSettings, caplog: pytest.LogCaptureFixture
) -> None:
    """A sweep the database refuses (its projects table is away for a moment) is reported and does not end the replica's
    re-drive: once the table is back, a later tick claims the publish no run holds and finishes it."""
    project_id = await _publishing(store, ONE_ACCEPTED)
    conninfo = f"host={state_settings.state_host} port={state_settings.state_port} user={state_settings.state_user} dbname={state_settings.state_database}"
    # Room for a second run, so a tick that lands while the publish is driven sweeps as every other tick does; and a
    # second between ticks, so the runner is closed while its re-drive waits for the next one, not in the middle of it.
    runner = PublishRunner(store, None, lease_seconds=300, redrive_seconds=1, concurrency=2, publisher_for=lambda _subject: _Publisher())

    async def reported() -> bool:
        return any("the publish re-drive could not sweep" in record.getMessage() for record in caplog.records)

    async with await psycopg.AsyncConnection.connect(conninfo, autocommit=True) as operator:
        await operator.execute("ALTER TABLE projects RENAME TO projects_away")
        runner.start()
        try:
            await _until(reported, "the re-drive never reported the sweep the database refused")
            await operator.execute("ALTER TABLE projects_away RENAME TO projects")
            await _until(lambda: _published(store, project_id), "the re-drive did not sweep again after the sweep that failed")
            # The run has recorded the publish and is giving its lease up: it ends before the runner is closed.
            await runner.idle()
        finally:
            await runner.close()


@pytest.mark.asyncio
async def test_a_publish_retried_before_the_failed_run_let_go_of_its_lease_gets_a_run(store: AnnotatorStore) -> None:
    """A failed run's `publish_failed` ends its lease with the state, so the retry the person fires next is claimable at
    once, even though the failed run has not yet released it; that release, arriving late, leaves the retry's lease."""
    project_id = await _publishing(store, ONE_ACCEPTED)
    assert await store.claim_publish("old-run", 300, project_id=project_id) == [project_id]
    await store.fire_project(project_id, event="publish_failed", actor="henry", error="catalog unreachable")
    await store.fire_project(project_id, event="publish", actor="henry", target_namespace=TARGET)
    publisher = _HeldPublisher()
    runner = _runner(store, publisher)

    run = runner.spawn(project_id)
    await publisher.entered.wait()
    await store.release_publish(project_id, "old-run")
    publisher.answer.set()
    assert run is not None
    await run

    project = await _state(store, project_id)
    assert (project.state, project.publish_error) == (ProjectState.PUBLISHED, None)


# --------------------------------------------------------------------------------------------------
# Over the catalog's doors: batches, a lost answer, a run cut short, a publish run again
# --------------------------------------------------------------------------------------------------


#: The annotator's ServiceAccount, which the lakehouse's grant on the publish warehouse names.
ANNOTATOR_ACCOUNT = "workbench-annotator"


@pytest.fixture
def lakehouse(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, cluster: ServiceAccountIssuer) -> Iterator[StandInLakehouse]:
    """The stand-in lakehouse over a directory catalog that holds the publish warehouse, as the estate declares it,
    admitting only the cluster's ServiceAccount tokens for its audience, as rask does."""
    monkeypatch.setattr(lakehouse_module, "WRITE_BACKOFF_S", 0.0)
    with stand_in_lakehouse(tmp_path / "lakehouse", cluster) as running:
        connect_catalog(running.inside, token=None).create_namespace(CreateNamespaceRequest(id=["annotations"]))
        yield running


def _annotator_pod(running: StandInLakehouse) -> ServiceToken:
    """The annotator pod's own token for the lakehouse, as its projection mounts it."""
    return running.projected(ANNOTATOR_ACCOUNT, running.root.parent / "annotator-token" / "token")


#: Each row a batch of its own: four labelled items publish in four batches, a create and three inserts.
ROW_BY_ROW = 1
FOUR_ITEMS = [(f"t{i}", TaskState.ACCEPTED, 1, PAGES, 24) for i in range(4)]


async def _publish_over_http(
    store: AnnotatorStore, project_id: str, running: StandInLakehouse, *, batch_bytes: int = ROW_BY_ROW, key_trusted_seconds: float = KEY_TRUSTED
) -> Any:
    publisher = CatalogPublisher(running.url, source="lake", session=lance.Session(), originator="henry", token=_annotator_pod(running).read)
    return await run_publish(
        store=store,
        project_id=project_id,
        publisher=publisher,
        namespace=TARGET,
        subject="henry",
        batch_bytes=batch_bytes,
        key_trusted_seconds=key_trusted_seconds,
    )


@pytest.mark.asyncio
async def test_a_publish_of_several_batches_writes_each_once_and_the_lakehouse_holds_its_run_on_every_version(
    store: AnnotatorStore, lakehouse: StandInLakehouse
) -> None:
    project_id = await _publishing(store, *FOUR_ITEMS, masked="t1")

    out = await _publish_over_http(store, project_id, lakehouse)

    project = await _state(store, project_id)
    record = project.published
    table = lakehouse.table(out.table_id)
    assert record is not None and (record.version, record.versions, out.batches_written) == (5, [1, 2, 3, 4, 5], 5)
    assert (table.version, table.count_rows(), table.schema.metadata[b"annotation.row_count"]) == (5, 5, b"5")
    assert table.schema.metadata[FORMAT_VERSION_KEY.encode()] == str(LABEL_FORMAT_VERSION).encode(), "the published table names no label format version"
    # Each insert carried a dictionary of its own batch's class, and the table holds the class as a dictionary still.
    classes = table.to_table(columns=["task_id", "label"])
    assert classes.schema.field("label").type == pa.dictionary(pa.int32(), pa.string()), "the published table's class is not dictionary-encoded"
    assert sorted(classes.to_pylist(), key=lambda row: (row["task_id"], row["label"])) == sorted(
        [{"task_id": f"t{i}", "label": CLASSES[i % 2]} for i in range(4)] + [{"task_id": "t1", "label": "ink"}], key=lambda row: (row["task_id"], row["label"])
    )
    # The painted mask is published as its run lengths beside the size they cover, which pycocotools decodes to the stroke.
    masks = table.to_table(columns=["annotation_id", "mask", "mask_height", "mask_width"], filter="annotation_id = 'ink'")
    [ink] = masks.to_pylist()
    assert (coco.decode({"size": [ink["mask_height"], ink["mask_width"]], "counts": ink["mask"]}) == PAINTED).all()
    published = [w for w in lakehouse.applied() if w.object_id != "annotations"]
    assert [w.door for w in published] == ["namespace/create", "table/create", "table/insert", "table/insert", "table/insert", "table/insert"]
    assert len({w.key for w in published}) == 6, "two writes shared a key"
    assert record.lineage is not None and (record.lineage.holds, record.lineage.inputs, record.lineage.problem) == (True, [PAGES], None)
    assert {(p.version, p.run_id) for p in lakehouse.provenance.values()} == {(v, run_id_of(record.publish_id)) for v in (1, 2, 3, 4, 5)}
    assert set(lakehouse.principals) == {f"kubernetes~system:serviceaccount:workbench:{ANNOTATOR_ACCOUNT}"}, "the publish is written as the annotator's pod"


@pytest.mark.asyncio
async def test_a_write_whose_answer_was_lost_is_sent_again_with_its_key_and_bytes_and_commits_once(store: AnnotatorStore, lakehouse: StandInLakehouse) -> None:
    project_id = await _publishing(store, *FOUR_ITEMS)
    lakehouse.lose_answers = {"table/insert": 1}

    out = await _publish_over_http(store, project_id, lakehouse)

    first_insert = lakehouse.applied("table/insert")[0]
    resent = [w for w in lakehouse.writes if w.key == first_insert.key]
    assert [(w.applied, w.digest) for w in resent] == [(True, first_insert.digest), (False, first_insert.digest)]
    assert (len(lakehouse.applied("table/insert")), lakehouse.table(out.table_id).count_rows(), out.version) == (3, 4, 4)


@pytest.mark.asyncio
async def test_a_write_the_catalog_refuses_is_sent_once_and_fails_the_publish_with_its_reason(store: AnnotatorStore, lakehouse: StandInLakehouse) -> None:
    """A refusal is the catalog's final answer about the write, unlike an answer that did not say whether it applied: the
    batch is not sent again, and the publish fails with the catalog's reason and what stands."""
    project_id = await _publishing(store, *FOUR_ITEMS)
    lakehouse.refusals = {"table/insert": "the write names no run"}

    with pytest.raises(ValidationError, match="the write names no run"):
        await _publish_over_http(store, project_id, lakehouse)

    failed = await _state(store, project_id)
    table = table_id_for(failed, failed.pending_publish_id or "", TARGET)
    assert [(w.door, w.applied) for w in lakehouse.writes if w.object_id == table] == [("table/create", True), ("table/insert", False)]
    assert (failed.state, failed.publish_error) == (
        ProjectState.PUBLISH_FAILED,
        f"catalog rejected the request: Invalid input: table/insert of {table} refused: the write names no run ({table} stands at version 1, holding 1 of 4 "
        "batches; publishing again writes the rest, and abandoning the publish starts a new table)",
    )


@pytest.mark.asyncio
async def test_a_publish_cut_short_says_what_stands_and_the_next_run_writes_only_the_rest(store: AnnotatorStore, lakehouse: StandInLakehouse) -> None:
    project_id = await _publishing(store, *FOUR_ITEMS)
    lakehouse.refuse_after = 2

    with pytest.raises(ServiceUnavailableError):
        await _publish_over_http(store, project_id, lakehouse)
    failed = await _state(store, project_id)
    lakehouse.refuse_after = None
    await store.fire_project(project_id, event="publish", actor="henry", target_namespace=TARGET)
    out = await _publish_over_http(store, project_id, lakehouse)

    table = table_id_for(failed, failed.pending_publish_id or "", TARGET)
    assert failed.publish_error is not None and failed.publish_error.endswith(
        f"({table} stands at version 2, holding 2 of 4 batches; publishing again writes the rest, and abandoning the publish starts a new table)"
    )
    assert (out.batches_written, len(lakehouse.applied("table/insert")), lakehouse.table(table).count_rows()) == (2, 3, 4)


@pytest.mark.asyncio
async def test_publishing_again_after_a_publish_writes_nothing(store: AnnotatorStore, lakehouse: StandInLakehouse) -> None:
    project_id = await _publishing(store, *FOUR_ITEMS)
    await _publish_over_http(store, project_id, lakehouse)
    writes = len(lakehouse.writes)

    again = await _publish_over_http(store, project_id, lakehouse)

    assert (again.already_published, len(lakehouse.writes)) == (True, writes)


async def _two_rows_a_batch(store: AnnotatorStore, project_id: str) -> int:
    """A byte budget that cuts this project's plan two rows to a batch: its rows are alike, each costing about the same."""
    project = await _state(store, project_id)
    assert project.pending_publish_id is not None and project.pending_publish_at is not None
    plan = build_plan(project, await store.publish_material(project_id), publish_id=project.pending_publish_id, published_at=project.pending_publish_at)
    return 2 * max(row_bytes(row) for row in plan.rows)


@pytest.mark.asyncio
@pytest.mark.parametrize("rerun", [pytest.param(0.5, id="halved"), pytest.param(2.0, id="doubled")])
async def test_a_publish_resumed_under_another_byte_budget_writes_the_batches_it_planned(
    store: AnnotatorStore, lakehouse: StandInLakehouse, rerun: float
) -> None:
    """The batches are the first run's: a later run under another budget neither sends a row twice nor skips one."""
    project_id = await _publishing(store, *FOUR_ITEMS)
    budget = await _two_rows_a_batch(store, project_id)
    lakehouse.refuse_after = 1
    with pytest.raises(ServiceUnavailableError):
        await _publish_over_http(store, project_id, lakehouse, batch_bytes=budget)
    lakehouse.refuse_after = None
    await store.fire_project(project_id, event="publish", actor="henry", target_namespace=TARGET)

    out = await _publish_over_http(store, project_id, lakehouse, batch_bytes=int(budget * rerun))

    table = lakehouse.table(out.table_id)
    applied = [w for w in lakehouse.applied() if w.door != "namespace/create"]
    assert (table.count_rows(), int(table.schema.metadata[b"annotation.row_count"])) == (4, 4)
    assert ([w.door for w in applied], len({w.key for w in applied})) == (["table/create", "table/insert"], 2)


@pytest.mark.asyncio
async def test_a_write_whose_key_is_held_by_an_unfinished_request_is_sent_again_once_it_answers(
    store: AnnotatorStore, lakehouse: StandInLakehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The first insert lands and its answer is held past the call's timeout: its resend meets 409 code 14, waits, and is
    answered from the first, which committed once."""
    monkeypatch.setattr(catalog_module, "WRITE_TIMEOUT_S", 0.3)
    monkeypatch.setattr(lakehouse_module, "IN_FLIGHT_WAITS_S", (0.4,) * 6)
    project_id = await _publishing(store, *FOUR_ITEMS)
    lakehouse.slow_answers = {"table/insert": (1, 1.0)}

    out = await _publish_over_http(store, project_id, lakehouse)

    held = [w for w in lakehouse.writes if w.key == lakehouse.applied("table/insert")[0].key]
    assert (held[0].applied, any(not w.applied for w in held[1:])) == (True, True)
    assert (len(lakehouse.applied("table/insert")), lakehouse.table(out.table_id).count_rows()) == (3, 4)


@pytest.mark.asyncio
@pytest.mark.parametrize("landed", [pytest.param(True, id="it-landed"), pytest.param(False, id="it-did-not-land")])
async def test_a_batch_unanswered_past_its_keys_lifetime_is_judged_by_the_table_not_resent_on_the_key(
    store: AnnotatorStore, lakehouse: StandInLakehouse, monkeypatch: pytest.MonkeyPatch, landed: bool
) -> None:
    """Past the lakehouse's key lifetime a resend under the key runs as a new request, which would append the batch again.
    So the table is read: a batch it holds is recorded unsent, and one it does not is sent."""
    monkeypatch.setattr(lakehouse_module, "WRITE_ATTEMPTS", 1)
    project_id = await _publishing(store, *FOUR_ITEMS)
    if landed:
        lakehouse.lose_answers = {"table/insert": 1}
    else:
        lakehouse.refuse_after = 1
    with pytest.raises((CommitOutcomeUnknownError, ServiceUnavailableError)):
        await _publish_over_http(store, project_id, lakehouse)
    lakehouse.refuse_after = None
    lakehouse.clock_offset = lakehouse.key_lifetime_s + 1
    await store.fire_project(project_id, event="publish", actor="henry", target_namespace=TARGET)

    out = await _publish_over_http(store, project_id, lakehouse, key_trusted_seconds=0.0)

    assert (len(lakehouse.applied("table/insert")), lakehouse.table(out.table_id).count_rows()) == (3, 4)


@pytest.mark.asyncio
async def test_a_run_that_lost_its_lease_and_then_fails_never_fails_the_retry_another_run_drives(
    store: AnnotatorStore, lakehouse: StandInLakehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Run A stops renewing (a frozen process: no heartbeat here) inside an insert the lakehouse holds and then refuses.
    Run B claims the lapsed publish, writes on and fails; the person retries under the same publish id, and run C claims
    it and is mid-write when A wakes to its refusal. A's failure is fenced out by its lease alone, the publish id being
    the same: C's publish stays `publishing` with no error."""
    monkeypatch.setenv("ANNOTATOR_PUBLISH_BATCH_BYTES", str(ROW_BY_ROW))
    get_annotator_settings.cache_clear()
    monkeypatch.setattr(lakehouse_module, "WRITE_ATTEMPTS", 1)
    project_id = await _publishing(store, *FOUR_ITEMS)

    def publisher(subject: str) -> CatalogPublisher:
        return CatalogPublisher(lakehouse.url, source="lake", session=lance.Session(), originator=subject, token=_annotator_pod(lakehouse).read)

    def runner(lease: int, heartbeat: float | None = None) -> PublishRunner:
        return PublishRunner(store, None, lease_seconds=lease, redrive_seconds=30, concurrency=1, publisher_for=publisher, heartbeat_seconds=heartbeat)

    a, b, c = runner(1, heartbeat=3600), runner(30), runner(30)
    lakehouse.key_lease_s = 1.0
    lakehouse.held_refusals = {"table/insert": (1, 6.0)}
    lakehouse.refuse_after = 3
    stalled = a.spawn(project_id)
    await _until(lambda: _sent(lakehouse, "table/create"), "run A never wrote its first batch")
    await _until(lambda: b.sweep(), "run B never claimed the lapsed publish")
    await _until(lambda: _failed(store, project_id), "run B did not end", seconds=20)
    lakehouse.refuse_after = None
    lakehouse.slow_answers = {"table/insert": (1, 8.0)}
    await store.fire_project(project_id, event="publish", actor="henry", target_namespace=TARGET)
    driving = c.spawn(project_id)
    assert stalled is not None and driving is not None and not stalled.done(), "run A woke before the arrangement was in place"

    await stalled

    during = await _state(store, project_id)
    await driving
    assert (during.state, during.publish_error) == (ProjectState.PUBLISHING, None), "the stale run failed the live retry"
    assert (await _state(store, project_id)).state is ProjectState.PUBLISHED


async def _sent(lakehouse: StandInLakehouse, door: str) -> bool:
    return len(lakehouse.applied(door)) >= 1


async def _applied(lakehouse: StandInLakehouse, door: str, count: int) -> bool:
    return len(lakehouse.applied(door)) >= count


async def _failed(store: AnnotatorStore, project_id: str) -> bool:
    return (await _state(store, project_id)).state is ProjectState.PUBLISH_FAILED


@pytest.mark.asyncio
async def test_a_namespace_create_whose_key_is_held_is_waited_for_never_taken_for_existing(
    store: AnnotatorStore, lakehouse: StandInLakehouse, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A namespace's create held before it applies outlasts its call: the resend meets 409 code 14, which says an earlier
    request under the key has not finished, not that the namespace exists. It is waited for, and the table is created
    in the namespace it made. (Held 3 s here, against a 0.5 s timeout, where a live hold may be far longer.)"""
    monkeypatch.setattr(catalog_module, "WRITE_TIMEOUT_S", 0.5)
    monkeypatch.setattr(lakehouse_module, "WRITE_BACKOFF_S", 0.0)
    monkeypatch.setattr(lakehouse_module, "IN_FLIGHT_WAITS_S", (0.5,) * 12)
    project_id = await _publishing(store, *FOUR_ITEMS)
    lakehouse.slow_requests = {"namespace/create": (1, 3.0)}

    out = await _publish_over_http(store, project_id, lakehouse)

    refused = [w for w in lakehouse.writes if w.door == "namespace/create" and not w.applied]
    assert (lakehouse.table(out.table_id).count_rows(), len(refused) > 0) == (4, True)


@pytest.mark.asyncio
async def test_a_sweep_never_claims_a_publish_its_own_process_still_has_a_run_of(store: AnnotatorStore) -> None:
    """A run on its way out (its publish failed, the person retried) is still this process's: claiming the retry under
    the same owner would let the old run's heartbeat renew, and its end release, the new lease while nobody drives it.
    The sweep leaves it until the old run ends, and claims it then."""
    project_id = await _publishing(store, ONE_ACCEPTED)
    publisher = _HeldPublisher()
    runner = _runner(store, publisher)
    old = runner.spawn(project_id)
    await publisher.entered.wait()
    await store.fire_project(project_id, event="publish_failed", actor="henry", error="the catalog went away")
    await store.fire_project(project_id, event="publish", actor="henry", target_namespace=TARGET)

    while_old_runs = await runner.sweep()

    publisher.answer.set()
    assert old is not None
    await old
    assert (while_old_runs, await runner.sweep()) == ([], [project_id])
    await runner.close()
