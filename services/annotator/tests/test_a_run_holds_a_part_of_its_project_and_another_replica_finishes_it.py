"""What a publish and an export hold of their project, and what becomes of one whose process died, each on the real state
store; a publish over the stand-in lakehouse's doors, an export into the pinned RustFS.

A run reads its project a part at a time, so its memory follows neither the project's size nor its items'. One killed in
the middle is finished by another replica from its first unwritten batch, reading nothing before it. One that is killed
again and again before it writes anything is ended as failed, saying so. An item reopened ends the exports that were
writing it as it stood.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import signal
import subprocess
import sys
import threading
import tracemalloc
from collections.abc import AsyncGenerator, Awaitable, Callable, Iterator
from functools import partial
from pathlib import Path
from typing import Any, Literal

import lance
import pyarrow as pa
import pytest
import pytest_asyncio
from lance_namespace import CreateNamespaceRequest
from pydantic import ValidationError

from annotator.core.config import AnnotatorSettings, get_annotator_settings
from annotator.projects import export_store, parts
from annotator.projects import runner as runner_module
from annotator.projects.exports import export_uri, fail_export, run_export
from annotator.projects.machines import IllegalTransition
from annotator.projects.models import AnnotationProject, ExportKind, ExportState, ExportTarget, ProjectExport, ProjectState, Shape, Task, new_id
from annotator.projects.runner import GIVEN_UP, MAX_CLAIMS, Runner
from annotator.projects.saga import run_publish
from annotator.state.store import AnnotatorStore
from services.annotator.tests.publish_corpus import Kept
from tests.identity import ServiceAccountIssuer
from tests.postgres import StateDatabase
from tests.rustfs import REGION, STORE_AUDIENCE, RustfsServer, rustfs_binary
from tests.stand_in_lakehouse import StandInLakehouse, stand_in_lakehouse
from workbench.exceptions import ServiceUnavailableError
from workbench.lancekit.catalog import NamespaceCatalogWriteTransport, connect_catalog


type Kind = Literal["publish", "export"]

TARGET = "annotations$acme"
GRANTED = "s3://workbench-exports/projects"
both = pytest.mark.parametrize("kind", ["publish", "export"])


@pytest_asyncio.fixture
async def store(state_settings: AnnotatorSettings) -> AsyncGenerator[AnnotatorStore]:
    opened = await AnnotatorStore.open(state_settings)
    yield opened
    await opened.close()


async def _frozen(store: AnnotatorStore, database: StateDatabase, items: int, boxes: int) -> str:
    """A frozen project of ``items`` accepted items of ``boxes`` boxes each: one made by a person's doors, the others its
    rows again under their own names."""
    project = AnnotationProject(
        tenant="acme", slug="vasa", state=ProjectState.LABELING, export_targets=[ExportTarget(target_id="target", kind=ExportKind.LANCE, location=GRANTED)]
    )
    await store.create_project(project)
    named = f"{project.project_id}-"
    first = f"{named}0000"
    item = {"task_id": first, "project_id": project.project_id, "source": {"kind": "chunks", "keys": ["k0"], "where": "lake~acme$notes"}}
    await store.send_tasks(project.project_id, [Task.model_validate(item | {"media": {"kind": "image"}})])
    await store.fire_task(first, event="claim", actor="gina")
    drawn = [Shape(shape_type="bbox", x=float(n), y=1.0, width=1.0, height=1.0, label="ship") for n in range(boxes)]
    await store.change_draft(first, author="gina", change=lambda _current, _now: (drawn, []), base_revision=0)
    await store.fire_task(first, event="submit", actor="gina")
    await store.fire_task(first, event="accept", actor="carol")
    with database.connect() as conn:
        conn.execute(
            "INSERT INTO tasks (task_id, project_id, state, ontology_version, document) SELECT %(named)s || lpad(n::text, 4, '0'), project_id, state, "
            "ontology_version, document || jsonb_build_object('task_id', %(named)s || lpad(n::text, 4, '0'), "
            "'source', document -> 'source' || jsonb_build_object('keys', jsonb_build_array('k' || n))) "
            "FROM tasks, generate_series(1, %(more)s) n WHERE task_id = %(first)s",
            {"named": named, "more": items - 1, "first": first},
        )
        conn.execute(
            "INSERT INTO drafts (task_id, revision, document) SELECT %(named)s || lpad(n::text, 4, '0'), revision, "
            "document || jsonb_build_object('task_id', %(named)s || lpad(n::text, 4, '0')) FROM drafts, generate_series(1, %(more)s) n WHERE task_id = %(first)s",
            {"named": named, "more": items - 1, "first": first},
        )
    await store.fire_project(project.project_id, event="freeze", actor="meg")
    return project.project_id


async def _begun(store: AnnotatorStore, kind: Kind, project_id: str) -> str:
    """Start the run a door would start, and answer the id its replica claims it by."""
    if kind == "publish":
        await store.fire_project(project_id, event="publish", actor="henry", target_namespace=TARGET)
        return project_id
    export_id = new_id()
    uri = export_uri(ExportKind.LANCE, GRANTED, f"vasa_{export_id[:12]}")
    await store.begin_export(project_id, target_id="target", export_id=export_id, uri=uri, started_by="henry")
    return export_id


async def _stands(store: AnnotatorStore, kind: Kind, project_id: str) -> tuple[str, str | None]:
    """How the project's publish or its last export stands, and why it failed."""
    if kind == "publish":
        project = await store.get_project(project_id)
        assert project is not None
        return project.state, project.publish_error
    export = (await store.exports_of(project_id))[-1]
    return export.state, export.error


async def _claim(store: AnnotatorStore, kind: Kind, owner: str) -> list[int]:
    """Claim as a replica does, under a lease that has lapsed once it is read: its process dies there."""
    if kind == "publish":
        return list((await store.claim_publishes(owner, 0)).values())
    return [claimed.attempts for claimed in (await store.claim_exports(owner, 0)).values()]


DONE = {"publish": ProjectState.PUBLISHED, "export": ExportState.WRITTEN}
FAILED = {"publish": ProjectState.PUBLISH_FAILED, "export": ExportState.FAILED}


# --------------------------------------------------------------------------------------------------
# What a run holds
# --------------------------------------------------------------------------------------------------


class _KeptExport(export_store.ExportSession):
    """A store that counts the rows it is given and keeps none."""

    def __init__(self) -> None:
        self.rows = 0
        self.version = 0

    def stands(self, uri: str) -> tuple[int, int | None] | None:
        return (self.version, self.version - 1) if self.version else None

    def write(self, table: pa.Table, uri: str, *, batch: int) -> int:
        self.rows += table.num_rows
        self.version += 1
        return self.version

    def scrub(self, text: str) -> str:
        return text


@both
@pytest.mark.asyncio
async def test_a_run_of_a_project_six_times_the_size_holds_no_more_memory(store: AnnotatorStore, state_database: StateDatabase, kind: Kind) -> None:
    """Parts and batches of a few items; the larger project is some sixty of each. What the Python heap holds at most while
    each project is written, the batches the stand-in was given let go."""
    most: dict[int, int] = {}
    for items in (100, 600):
        project_id = await _frozen(store, state_database, items, boxes=20)
        began = await _begun(store, kind, project_id)
        project = await store.get_project(project_id)
        assert project is not None
        tracemalloc.start()
        try:
            if kind == "publish":
                wrote = await run_publish(
                    store=store,
                    project_id=project_id,
                    publisher=Kept(),
                    namespace=TARGET,
                    subject="henry",
                    batch_bytes=100_000,
                    key_trusted_seconds=3600,
                    part_bytes=100_000,
                )
                assert wrote.rows == items * 20
            else:
                await store.claim_exports("run", 300, export_id=began)
                export = await store.get_export(began)
                assert export is not None
                session = _KeptExport()
                await run_export(store=store, project=project, export=export, session=session, owner="run", batch_bytes=100_000, part_bytes=100_000)
                assert session.rows == items * 20
            most[items] = tracemalloc.get_traced_memory()[1]
        finally:
            tracemalloc.stop()

    assert most[600] < 1.5 * most[100], f"the run's memory grew with its project: {most}"


@pytest.mark.asyncio
async def test_a_part_far_into_a_project_reads_no_more_of_the_database_than_the_first(
    store: AnnotatorStore, state_settings: AnnotatorSettings, state_database: StateDatabase
) -> None:
    """Every draft is read about once over a whole project, by the database's own count: each part begins where it stands,
    and not from the project's first item, which would make a run's time grow with the square of its project."""
    project_id = await _frozen(store, state_database, items=1500, boxes=1)
    with state_database.connect() as conn:
        conn.execute("ANALYZE")
    drafts_read = "SELECT coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0) AS read FROM pg_stat_user_tables WHERE relname = 'drafts'"
    reading = await AnnotatorStore.open(state_settings)
    with state_database.connect() as conn:
        before = conn.execute(drafts_read).fetchone()

    start, items = "", 0
    while part := await reading.publish_part(project_id, start, inclusive=False, budget=50_000):
        start, items = part[-1].task_id, items + len(part)
    await reading.close()  # a session's counts are the database's once it ended

    with state_database.connect() as conn:
        after = conn.execute(drafts_read).fetchone()
    assert before is not None and after is not None and items == 1500
    assert items <= int(str(after[0])) - int(str(before[0])) < 3 * items


# --------------------------------------------------------------------------------------------------
# A run whose process died
# --------------------------------------------------------------------------------------------------


@pytest.fixture
def lakehouse(tmp_path: Path) -> Iterator[StandInLakehouse]:
    with stand_in_lakehouse(tmp_path / "lakehouse") as running:
        connect_catalog(running.inside, token=None).create_namespace(CreateNamespaceRequest(id=["annotations"]))
        yield running


@pytest.fixture
def deployed(
    lakehouse: StandInLakehouse,
    cluster: ServiceAccountIssuer,
    state_settings: AnnotatorSettings,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> Iterator[RustfsServer]:
    """The environment of an annotator that publishes to the stand-in lakehouse and exports to RustFS, a batch every two items."""
    rustfs = RustfsServer(rustfs_binary(), tmp_path / "rustfs", cluster)
    token = cluster.project(tmp_path / "token", "workbench-annotator", audience=STORE_AUDIENCE)
    monkeypatch.setenv("WORKBENCH_SOURCES", json.dumps([{"kind": "sjobod", "name": "lake", "uri": lakehouse.url}]))
    monkeypatch.setenv("ANNOTATOR_EXPORT_STORE_URL", rustfs.url)
    monkeypatch.setenv("ANNOTATOR_EXPORT_STORE_REGION", REGION)
    monkeypatch.setenv("ANNOTATOR_EXPORT_STORE_TOKEN_FILE", str(token))
    monkeypatch.setenv("ANNOTATOR_EXPORT_GRANTS", json.dumps([GRANTED]))
    monkeypatch.setenv("ANNOTATOR_PUBLISH_BATCH_BYTES", "3000")
    get_annotator_settings.cache_clear()
    yield rustfs
    rustfs.close()


#: A replica of its own process. Its third write lands, and the process says so and never hears of it.
DIES_AFTER_ITS_THIRD_WRITE = """
import asyncio, threading
from annotator.core.config import get_annotator_settings
from annotator.projects.export_store import ExportSession
from annotator.projects.lakehouse import CatalogPublisher
from annotator.projects.runner import Runner
from annotator.state.store import AnnotatorStore

writes = []
def landed():
    writes.append(1)
    if len(writes) == 3:
        print("landed", flush=True)
        return True

def write(self, *args, _write=ExportSession.write, **named):
    version = _write(self, *args, **named)
    if landed():
        threading.Event().wait()
    return version

async def write_batch(self, *args, _write=CatalogPublisher.write_batch, **named):
    version = await _write(self, *args, **named)
    if landed():
        await asyncio.Event().wait()
    return version

ExportSession.write, CatalogPublisher.write_batch = write, write_batch

async def main():
    runner = Runner(await AnnotatorStore.open(get_annotator_settings()), None, lease_seconds=2, redrive_seconds=30, concurrency=1)
    await runner.sweep()
    await runner.idle()

asyncio.run(main())
"""


@both
@pytest.mark.asyncio
async def test_a_run_killed_in_the_middle_is_finished_by_another_replica_which_reads_no_written_batch_and_writes_no_row_twice(
    store: AnnotatorStore, state_database: StateDatabase, lakehouse: StandInLakehouse, deployed: RustfsServer, monkeypatch: pytest.MonkeyPatch, kind: Kind
) -> None:
    """Killed once its third batch landed and before it heard so: the batch's own write cannot be told from one that never
    arrived but by the lakehouse's key or the table's rows."""
    project_id = await _frozen(store, state_database, items=12, boxes=3)
    began = await _begun(store, kind, project_id)
    replica = await asyncio.create_subprocess_exec(sys.executable, "-c", DIES_AFTER_ITS_THIRD_WRITE, env=dict(os.environ), stdout=subprocess.PIPE)
    try:
        assert replica.stdout is not None
        said = await asyncio.wait_for(replica.stdout.readline(), timeout=60)
    finally:
        replica.send_signal(signal.SIGKILL) if replica.returncode is None else None
        await replica.wait()
    assert said == b"landed\n", "the replica ended before its third write"
    batches = await _batches(store, kind, project_id)
    read: list[str] = []
    publish_part = store.publish_part

    async def noted(project: str, start: str, *, inclusive: bool, budget: int) -> Any:  # noqa: ANN401 - the store's own answer
        part = await publish_part(project, start, inclusive=inclusive, budget=budget)
        read.extend(item.task_id for item in part)
        return part

    monkeypatch.setattr(store, "publish_part", noted)
    runner = Runner(store, None, lease_seconds=300, redrive_seconds=30, concurrency=1)
    while_it_held = await runner.sweep()
    await _until(runner.sweep, "the dead replica's lease never lapsed")
    await runner.idle()

    assert while_it_held == [], "a replica took the work up while the dead one's lease stood"
    assert await _stands(store, kind, project_id) == (DONE[kind], None)
    assert [batch.version is not None for batch in batches][:4] == [True, True, False, False]
    assert min(read) == batches[2].first_task > f"{project_id}-0000", "a batch already written was read again"
    assert _task_rows(_written(lakehouse, deployed, began, await store.get_project(project_id), await store.exports_of(project_id))) == {
        f"{project_id}-{n:04d}": 3 for n in range(12)
    }


@both
@pytest.mark.asyncio
@pytest.mark.parametrize("outlasts", [pytest.param(False, id="the-write-ends-first"), pytest.param(True, id="the-write-outlasts-it")])
async def test_a_shutdown_gives_no_run_away_while_its_write_is_in_its_thread_so_no_row_is_written_twice(
    store: AnnotatorStore,
    state_database: StateDatabase,
    lakehouse: StandInLakehouse,
    deployed: RustfsServer,
    monkeypatch: pytest.MonkeyPatch,
    kind: Kind,
    outlasts: bool,
) -> None:
    """A replica is shut down while its third batch is on its way, and another looks for work meanwhile. It finds none
    until the write is over: given up before then, both would write the batch. A write the shutdown cannot wait for
    leaves the lease to lapse, by which time its thread has ended with its process."""
    project_id = await _frozen(store, state_database, items=12, boxes=3)
    began = await _begun(store, kind, project_id)
    sending, answer, over, writes, renewed = threading.Event(), threading.Event(), threading.Event(), list[int](), list[str]()

    def held_back(write: Callable[..., Any]) -> Callable[..., Any]:
        def third(*args: object, **named: object) -> Any:  # noqa: ANN401 - the write's own answer
            writes.append(1)
            if (nth := len(writes)) == 3:
                sending.set()
                assert answer.wait(30)
            try:
                return write(*args, **named)
            finally:
                over.set() if nth == 3 else None

        return third

    for door in ["create", "insert"] if kind == "publish" else ["write"]:
        of = NamespaceCatalogWriteTransport if kind == "publish" else export_store.ExportSession
        monkeypatch.setattr(of, door, held_back(getattr(of, door)))
    renew = store.renew_publish if kind == "publish" else store.renew_export

    async def noted(what: str, owner: str, lease_seconds: int) -> bool:
        renewed.append(owner)
        return await renew(what, owner, lease_seconds)

    monkeypatch.setattr(store, "renew_publish" if kind == "publish" else "renew_export", noted)
    first = Runner(store, None, lease_seconds=300, redrive_seconds=30, concurrency=1, heartbeat_seconds=0.02, close_seconds=0.1 if outlasts else 30)
    second = Runner(store, None, lease_seconds=300, redrive_seconds=30, concurrency=1)
    await first.sweep()
    assert await asyncio.to_thread(sending.wait, 30)

    closing = asyncio.create_task(first.close())
    if outlasts:
        await closing
    else:
        before = len(renewed)
        await _until(_answer(lambda: closing.done() or len(renewed) > before + 2), "the first replica neither closed nor held its lease")
    meanwhile = await second.sweep()
    await second.idle()
    answer.set()
    assert await asyncio.to_thread(over.wait, 30)
    await closing
    if outlasts:
        with state_database.connect() as conn:
            conn.execute("UPDATE projects SET publish_lease_until = now() WHERE publish_owner IS NOT NULL")
            conn.execute("UPDATE exports SET lease_until = now() WHERE owner IS NOT NULL")
    if not meanwhile:
        await _until(second.sweep, "the work was never given up")
        await second.idle()

    table = _written(lakehouse, deployed, began, await store.get_project(project_id), await store.exports_of(project_id))
    assert table.num_rows == 12 * 3
    assert meanwhile == [], "another replica took the work up while the first one's write was on its way"
    assert await _stands(store, kind, project_id) == (DONE[kind], None)
    assert _task_rows(table) == {f"{project_id}-{n:04d}": 3 for n in range(12)}


async def _batches(store: AnnotatorStore, kind: Kind, project_id: str) -> Any:  # noqa: ANN401 - the run's batches, whichever holds them
    if kind == "export":
        return (await store.exports_of(project_id))[-1].batches
    project = await store.get_project(project_id)
    assert project is not None and project.pending_writes is not None
    return project.pending_writes.planned


def _written(lakehouse: StandInLakehouse, rustfs: RustfsServer, began: str, project: AnnotationProject | None, exports: list[ProjectExport]) -> pa.Table:
    """The table the run wrote."""
    assert project is not None
    if project.published is not None:
        return lakehouse.table(project.published.table_id).to_table()
    uri = next(export.uri for export in exports if export.export_id == began)
    return lance.dataset(uri, storage_options=rustfs.root_storage_options()).to_table()


def _task_rows(table: pa.Table) -> dict[str, int]:
    """How many rows the table holds of each item, no annotation twice."""
    ids = list(zip(table.column("task_id").to_pylist(), table.column("annotation_id").to_pylist(), strict=True))
    assert len(set(ids)) == len(ids), "a row was written twice"
    return {task: sum(1 for of, _ in ids if of == task) for task, _ in ids}


def _answer[T](ask: Callable[[], T]) -> Callable[[], Awaitable[T]]:
    async def asked() -> T:
        return ask()

    return asked


async def _until[T](ask: Callable[[], Awaitable[T]], otherwise: str) -> T:
    async with asyncio.timeout(30):
        while not (answer := await ask()):
            await asyncio.sleep(0.05)
    assert answer, otherwise
    return answer


@both
@pytest.mark.asyncio
async def test_a_run_that_dies_three_times_before_it_writes_anything_has_failed_and_a_person_may_start_it_again(
    store: AnnotatorStore, state_database: StateDatabase, lakehouse: StandInLakehouse, deployed: RustfsServer, kind: Kind
) -> None:
    project_id = await _frozen(store, state_database, items=4, boxes=3)
    began = await _begun(store, kind, project_id)
    claims = [await _claim(store, kind, f"dead-{n}") for n in range(MAX_CLAIMS)]
    runner = Runner(store, None, lease_seconds=300, redrive_seconds=30, concurrency=1)

    await runner.sweep()
    await runner.idle()
    ended = await _stands(store, kind, project_id)
    later = await runner.sweep()
    if kind == "publish":
        await store.fire_project(project_id, event="publish", actor="henry", target_namespace=TARGET)
    else:
        await store.resume_export(project_id, began, "noor")
    await runner.sweep()
    await runner.idle()

    assert claims == [[1], [2], [3]]
    assert ended[0] == FAILED[kind] and ended[1] is not None and ended[1].startswith(GIVEN_UP), ended
    assert later == [], "what was given up was taken up again"
    assert await _stands(store, kind, project_id) == (DONE[kind], None)


@both
@pytest.mark.asyncio
async def test_a_run_is_counted_from_the_last_batch_written_and_one_a_shutdown_stopped_is_not_counted(
    store: AnnotatorStore, state_database: StateDatabase, lakehouse: StandInLakehouse, deployed: RustfsServer, monkeypatch: pytest.MonkeyPatch, kind: Kind
) -> None:
    """More replicas than a run may die in are shut down before the first batch; two die; one writes a batch and is shut
    down before the next; two more die: five deaths and shutdowns past the bound, and the work is still taken up."""
    project_id = await _frozen(store, state_database, items=12, boxes=3)
    await _begun(store, kind, project_id)
    publish_part = store.publish_part

    async def shut_down_before_batch(nth: int) -> bool:
        """A replica whose run is shut down as it comes to read its ``nth`` batch. Whether it came so far: a run that was
        given up ends before."""
        reading, batches = asyncio.Event(), list[str]()

        async def parked(project: str, start: str, *, inclusive: bool, budget: int) -> Any:  # noqa: ANN401 - the store's own answer
            if inclusive and start:
                batches.append(start)
            if len(batches) == nth:
                reading.set()
                await asyncio.Event().wait()
            return await publish_part(project, start, inclusive=inclusive, budget=budget)

        with monkeypatch.context() as patched:
            patched.setattr(store, "publish_part", parked)
            replica = Runner(store, None, lease_seconds=300, redrive_seconds=30, concurrency=1)
            await replica.sweep()
            came, ended = asyncio.create_task(reading.wait()), asyncio.create_task(replica.idle())
            await asyncio.wait({came, ended}, return_when=asyncio.FIRST_COMPLETED)
            came.cancel()
            await replica.close()
            await ended
            return reading.is_set()

    reached = [await shut_down_before_batch(1) for _ in range(MAX_CLAIMS + 1)]
    before = [await _claim(store, kind, f"dead-{n}") for n in range(2)]
    reached.append(await shut_down_before_batch(2))
    after = [await _claim(store, kind, f"dead-{n}") for n in range(2)]
    runner = Runner(store, None, lease_seconds=300, redrive_seconds=30, concurrency=1)
    await runner.sweep()
    await runner.idle()

    assert reached == [True] * (MAX_CLAIMS + 2), "a run a shutdown stopped was counted, and the work was given up"
    assert (before, after) == ([[1], [2]], [[1], [2]])
    assert await _stands(store, kind, project_id) == (DONE[kind], None)


# --------------------------------------------------------------------------------------------------
# An item reopened
# --------------------------------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("changed", ["an-item-reopened", "a-skipped-item-given-back", "the-project-opened"])
async def test_an_item_that_changes_during_an_export_ends_it_and_only_a_new_one_is_written(
    store: AnnotatorStore, state_database: StateDatabase, deployed: RustfsServer, monkeypatch: pytest.MonkeyPatch, changed: str
) -> None:
    """The store holds the export's second batch back while the item changes: the export has ended with the change, in
    words, its run writes nothing after that batch, and it cannot be resumed. Once every item is settled again a new
    export holds the project as it is then."""
    project_id = await _frozen(store, state_database, items=6, boxes=3)
    last, skipped = f"{project_id}-0005", changed == "a-skipped-item-given-back"
    if skipped:
        await store.fire_project(project_id, event="open", actor="meg")
        await store.fire_task(last, event="reopen", actor="meg")
        await store.fire_task(last, event="claim", actor="gina")
        await store.fire_task(last, event="skip", actor="gina")
        await store.fire_project(project_id, event="freeze", actor="meg")
    first = await _begun(store, "export", project_id)
    writing, answer, writes = threading.Event(), threading.Event(), list[str]()
    write = export_store.ExportSession.write

    def held(self: export_store.ExportSession, table: pa.Table, uri: str, *, batch: int) -> int:
        writes.append(uri)
        if len(writes) == 2:
            writing.set()
            assert answer.wait(30)
        return write(self, table, uri, batch=batch)

    monkeypatch.setattr(export_store.ExportSession, "write", held)
    runner = Runner(store, None, lease_seconds=300, redrive_seconds=30, concurrency=1)
    await runner.sweep()
    assert await asyncio.to_thread(writing.wait, 30)

    match changed:
        case "an-item-reopened":
            await store.fire_task(last, event="reopen", actor="meg")
        case "a-skipped-item-given-back":
            await store.fire_task(last, event="requeue", actor="meg")
        case _:
            await store.fire_project(project_id, event="open", actor="meg")
    at_once = await store.get_export(first)
    answer.set()
    await runner.idle()
    ended = await store.get_export(first)
    with pytest.raises(IllegalTransition, match="Export again once every item is accepted or skipped"):
        await store.resume_export(project_id, first, "noor")

    opened = "Labeling was opened again" if changed == "the-project-opened" else "An item was reopened"
    assert at_once is not None and (at_once.state, at_once.error, at_once.resumable) == (
        ExportState.FAILED,
        f"{opened} while this export was being written. Export again once every item is accepted or skipped.",
        False,
    )
    assert (ended, len(writes)) == (at_once, 2), "the run went on writing, or wrote over how its export ended"
    if changed == "the-project-opened":
        await store.fire_project(project_id, event="freeze", actor="meg")
    else:
        await store.fire_task(last, event="claim", actor="gina")
        await store.change_draft(last, author="gina", change=lambda _c, _n: ([Shape(shape_type="tag", label="ship")], []), base_revision=1)
        await store.fire_task(last, event="submit", actor="gina")
        await store.fire_task(last, event="accept", actor="carol")
    second = await _begun(store, "export", project_id)
    await runner.sweep()
    await runner.idle()
    whole = await store.get_export(second)
    assert whole is not None and (whole.state, whole.error) == (ExportState.WRITTEN, None)
    rows = _task_rows(lance.dataset(whole.uri, storage_options=deployed.root_storage_options()).to_table())
    assert rows == {f"{project_id}-{n:04d}": 3 for n in range(5)} | {last: 3 if changed == "the-project-opened" else 1}


@pytest.mark.asyncio
@pytest.mark.parametrize("changed", ["an-item-reopened", "the-project-opened"])
async def test_an_export_that_failed_says_once_an_item_changes_that_it_cannot_go_on_and_what_to_do(
    store: AnnotatorStore, state_database: StateDatabase, changed: str
) -> None:
    project_id = await _frozen(store, state_database, items=2, boxes=1)
    began = await _begun(store, "export", project_id)
    await store.claim_exports("run", 300, export_id=began)
    export = await store.get_export(began)
    assert export is not None
    await fail_export(store, export, "run", "The object store did not answer.")

    if changed == "an-item-reopened":
        await store.fire_task(f"{project_id}-0001", event="reopen", actor="meg")
    else:
        await store.fire_project(project_id, event="open", actor="meg")

    after = await store.get_export(began)
    what = "An item was reopened" if changed == "an-item-reopened" else "Labeling was opened again"
    said = f"{what}, so this export cannot go on. Export again once every item is accepted or skipped."
    assert after is not None and (after.state, after.error, after.resumable) == (ExportState.FAILED, said, False)
    with pytest.raises(IllegalTransition, match=re.escape(said)):
        await store.resume_export(project_id, began, "noor")


@pytest.mark.asyncio
async def test_an_export_says_how_many_of_its_items_it_has_read(
    store: AnnotatorStore, state_database: StateDatabase, deployed: RustfsServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Each part is said as it is read, where a run says so every two seconds."""
    monkeypatch.setattr(parts, "SAID_EVERY_S", 0)
    monkeypatch.setattr(runner_module, "run_export", partial(run_export, part_bytes=20_000))
    project_id = await _frozen(store, state_database, items=60, boxes=3)
    began = await _begun(store, "export", project_id)
    change_export, seen = store.change_export, list[tuple[int | None, int]]()

    async def noted(*args: Any, **named: Any) -> ProjectExport:  # noqa: ANN401 - the store's own arguments
        export = await change_export(*args, **named)
        if not export.batches and export.state is ExportState.WRITING:
            seen.append((export.items, export.items_read))
        return export

    monkeypatch.setattr(store, "change_export", noted)
    runner = Runner(store, None, lease_seconds=300, redrive_seconds=30, concurrency=1)
    await runner.sweep()
    await runner.idle()

    ended = await store.get_export(began)
    assert ended is not None and ended.state is ExportState.WRITTEN
    read = [items for _, items in seen]
    assert {total for total, _ in seen} == {60}
    assert len(read) > 2 and read == sorted(set(read)) and read[-1] == 60, read


def test_a_batch_larger_than_a_run_sets_memory_aside_for_is_refused_as_the_service_starts(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ANNOTATOR_PUBLISH_BATCH_BYTES", str(16 * 1024 * 1024 + 1))
    with pytest.raises(ValidationError, match=r"ANNOTATOR_PUBLISH_BATCH_BYTES\n.*less than or equal to 16777216"):
        AnnotatorSettings()


class _NoNamespace(Kept):
    """A lakehouse that makes no namespace, so a publish is planned and sends no batch."""

    async def create_namespace(self, namespace: str, **_: object) -> None:
        raise ServiceUnavailableError("the lakehouse did not answer")


@pytest.mark.asyncio
@pytest.mark.parametrize("sent", [pytest.param(False, id="nothing-sent"), pytest.param(True, id="a-batch-sent")])
async def test_a_publish_that_failed_before_an_item_was_reopened_writes_the_project_as_it_is_now_or_says_it_cannot(
    store: AnnotatorStore, state_database: StateDatabase, lakehouse: StandInLakehouse, deployed: RustfsServer, sent: bool
) -> None:
    """The item comes back with as many labels as it had, which no count of rows tells apart. With nothing sent, the
    publish is planned again; with a batch in the lakehouse it does not go on, and says the way out."""
    project_id = await _frozen(store, state_database, items=6, boxes=3)
    last = f"{project_id}-0005"
    lakehouse.refuse_after = 1 if sent else None
    runner = Runner(store, None, lease_seconds=300, redrive_seconds=30, concurrency=1)
    fails = runner if sent else Runner(store, None, lease_seconds=300, redrive_seconds=30, concurrency=1, publisher_for=lambda _subject: _NoNamespace())
    await _begun(store, "publish", project_id)
    await fails.sweep()
    await fails.idle()
    failed = await _stands(store, "publish", project_id)
    lakehouse.refuse_after = None
    await store.fire_task(last, event="reopen", actor="meg")
    await store.fire_task(last, event="claim", actor="gina")
    drawn = [Shape(shape_type="bbox", x=float(n), y=1.0, width=1.0, height=1.0, label="walrus") for n in range(3)]
    await store.change_draft(last, author="gina", change=lambda _c, _n: (drawn, []), base_revision=1)
    await store.fire_task(last, event="submit", actor="gina")
    await store.fire_task(last, event="accept", actor="carol")

    await _begun(store, "publish", project_id)
    await runner.sweep()
    await runner.idle()

    assert failed[0] == ProjectState.PUBLISH_FAILED
    project = await store.get_project(project_id)
    assert project is not None
    if sent:
        assert project.state is ProjectState.PUBLISH_FAILED and project.publish_error is not None
        assert project.publish_error == (
            "An item was reopened after part of this publish was written, so the rest no longer fits it. "
            "Abandon this publish and publish again. What it wrote stays, named on the project."
        )
        return
    assert (project.state, project.publish_error) == (ProjectState.PUBLISHED, None)
    table = _written(lakehouse, deployed, project_id, project, [])
    labels = {row["label"] for row in table.select(["task_id", "label"]).to_pylist() if row["task_id"] == last}
    assert (_task_rows(table), labels) == ({f"{project_id}-{n:04d}": 3 for n in range(6)}, {"walrus"})
