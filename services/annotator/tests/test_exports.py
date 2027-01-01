"""Exports to an S3 location a project names (ADR 0039), over the annotator's doors, against a real RustFS whose STS takes
the test cluster's ServiceAccount tokens (`tests.rustfs`): a Lance table, a Hugging Face–layout dataset `datasets` loads,
and the refusal of a location the workbench was not granted, whether the deployment's grant or the store refuses it.

The project's state is rows in a PostgreSQL database of the test's own; nothing is stood in.
"""

from __future__ import annotations

import asyncio
import re
import socket
import threading
import time
from collections.abc import Callable, Iterator
from datetime import UTC, datetime, timedelta
from functools import partial
from pathlib import Path
from typing import Any, cast

import lance
import numpy as np
import pyarrow as pa
import pycocotools.mask as coco
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from annotator.api.security import current_subject
from annotator.api.v1.endpoints.exports import router as exports_router
from annotator.api.v1.endpoints.projects import router as projects_router
from annotator.core.config import get_annotator_settings
from annotator.projects import export_store
from annotator.projects.issued import IssuedProposal, answered
from annotator.projects.label_format import FORMAT_VERSION_KEY, LABEL_FORMAT_VERSION
from annotator.projects.models import AnnotationProject, Draft, ExportState, Link, ProjectExport, ProjectState, Shape, Task
from annotator.projects.publish import PUBLISHED_LABELS_SCHEMA
from annotator.projects.runner import Runner
from annotator.state.store import AnnotatorStore, StatementCancelled
from tests.identity import ServiceAccountIssuer
from tests.published import planned
from tests.rustfs import REGION, STORE_AUDIENCE, RustfsServer, rustfs_binary, training_script_load
from tests.telemetry_sinks import MemorySinks
from workbench.exceptions import ServiceUnavailableError
from workbench.media_time import TimeBase


GRANTED = "s3://workbench-exports/projects"
#: A bucket the store holds and grants the workbench nothing on, which a deployment's grant names anyway.
NOT_GRANTED_BY_THE_STORE = "s3://not-granted"
#: The lease an export run holds in the tests that outlast one, in seconds.
LEASE = 2


@pytest.fixture
def rustfs(tmp_path: Path, cluster: ServiceAccountIssuer) -> Iterator[RustfsServer]:
    server = RustfsServer(rustfs_binary(), tmp_path / "rustfs", cluster)
    yield server
    server.close()


@pytest.fixture
def exports(
    state_app: Callable[..., FastAPI], rustfs: RustfsServer, cluster: ServiceAccountIssuer, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[tuple[TestClient, AnnotatorStore]]:
    """The export doors over the store, the deployment naming the store, the annotator's projected token for it, and a
    grant of `workbench-exports/projects` and of a bucket the store itself does not grant."""
    token = cluster.project(tmp_path / "token", "workbench-annotator", audience=STORE_AUDIENCE)
    monkeypatch.setenv("ANNOTATOR_EXPORT_STORE_URL", rustfs.url)
    monkeypatch.setenv("ANNOTATOR_EXPORT_STORE_REGION", REGION)
    monkeypatch.setenv("ANNOTATOR_EXPORT_STORE_TOKEN_FILE", str(token))
    monkeypatch.setenv("ANNOTATOR_EXPORT_GRANTS", f'["{GRANTED}", "{NOT_GRANTED_BY_THE_STORE}"]')
    get_annotator_settings.cache_clear()
    app = state_app(exports_router, projects_router)
    with TestClient(app) as client:
        yield client, app.state.store


def _proposed(task_id: str) -> IssuedProposal:
    """The box a model proposed on a task, as assist records the endpoint's answer."""
    return IssuedProposal(
        proposal_id=f"p-{task_id}", answer_id=f"a-{task_id}", model="stand-in", version="v7", score=0.9, shape_type="bbox", label="ship",
        x=1.0, y=2.0, width=3.0, height=4.0,
    )  # fmt: skip


#: The frame the kept box is pinned to: frame 269,999 of a 25 fps film, which float seconds cannot name.
FRAME = {"time_start": 269_999, "time_end": 269_999, "time_base": TimeBase(num=1, den=25)}


#: A brush stroke painted on the film's frame, 6 rows by 8 columns.
PAINTED = np.tri(6, 8, 2, dtype=np.uint8) - np.tri(6, 8, -2, dtype=np.uint8)


def _kept(task_id: str, *, painted: bool = False) -> Callable[[Draft | None, datetime], tuple[list[Shape], list[Link]]]:
    """The annotator keeps the model's box, on one frame of the film: its row names the model and its version; when
    ``painted``, beside it a person paints a mask."""
    box = answered(_proposed(task_id)).model_copy(update={"source": "model:stand-in", "model_version": "v7", "confidence": 0.9, **FRAME})
    counts = coco.encode(np.asfortranarray(PAINTED))["counts"].decode()
    ink = Shape.model_validate(
        {"shape_type": "mask", "x": 1.0, "y": 1.0, "width": 8.0, "height": 6.0, "label": "ink", "mask": counts, "mask_height": 6, "mask_width": 8, **FRAME}
    )
    return lambda _current, _now: ([box, ink] if painted else [box], [])


def _frozen(client: TestClient, store: AnnotatorStore, slug: str = "vasa", *, settled: bool = True, painted: bool = False) -> str:
    """A frozen project of three items: two accepted with a model's box each, one skipped; unless ``settled``, the
    second is frozen while still claimed; when ``painted``, the first also holds a painted mask."""
    portal = client.portal
    assert portal is not None
    project = AnnotationProject(tenant="acme", slug=slug, state=ProjectState.LABELING)
    portal.call(store.create_project, project)
    # Task ids are unique across projects: an unsettled project's are its own.
    name = "t" if settled else "u"
    tasks = [
        Task.model_validate(
            {
                "task_id": f"{name}{i}",
                "project_id": project.project_id,
                "source": {"kind": "chunks", "keys": [f"{name}{i}"], "where": "lake~acme$notes"},
                "media": {"kind": "video", "time_base": {"num": 1, "den": 25}},
            }
        )
        for i in range(3)
    ]
    portal.call(store.send_tasks, project.project_id, tasks)
    for i, task in enumerate(tasks):
        portal.call(lambda t=task.task_id: store.fire_task(t, event="claim", actor="gina"))
        if i == 1 and not settled:
            continue
        if i == 2:
            portal.call(lambda t=task.task_id: store.fire_task(t, event="skip", actor="gina"))
            continue
        portal.call(store.issue_proposals, task.task_id, [_proposed(task.task_id)])
        portal.call(lambda t=task.task_id, p=painted and i == 0: store.change_draft(t, author="gina", change=_kept(t, painted=p), base_revision=0))
        portal.call(lambda t=task.task_id: store.fire_task(t, event="submit", actor="gina"))
        portal.call(lambda t=task.task_id: store.fire_task(t, event="accept", actor="carol"))
    portal.call(lambda: store.fire_project(project.project_id, event="freeze", actor="meg"))
    return project.project_id


def _project(client: TestClient, store: AnnotatorStore, project_id: str) -> AnnotationProject:
    portal = client.portal
    assert portal is not None
    project = portal.call(store.get_project, project_id)
    assert project is not None
    return project


def _exports(client: TestClient, store: AnnotatorStore, project_id: str) -> list[ProjectExport]:
    portal = client.portal
    assert portal is not None
    return portal.call(store.exports_of, project_id)


def _ended(client: TestClient, answer: Any) -> dict[str, Any]:
    """The export whose door answered ``answer``, as the project's read says it once the run that took it up ended."""
    assert answer.status_code == 202, answer.text
    portal = client.portal
    assert portal is not None
    portal.call(cast("FastAPI", client.app).state.runner.idle)
    project = client.get("/".join(answer.url.path.split("/")[:3])).json()
    return next(export for export in project["recent_exports"] if export["export_id"] == answer.json()["export_id"])


def _another_runner(client: TestClient, store: AnnotatorStore, *, lease: int = LEASE, heartbeat: float | None = None) -> Runner:
    """Another replica's runner over the same database."""
    return Runner(store, None, lease_seconds=lease, redrive_seconds=3600, concurrency=2, heartbeat_seconds=heartbeat)


def _lease(store: AnnotatorStore, client: TestClient, export_id: str) -> datetime:
    """Until when the run holding the export holds it, on the store's record."""

    async def read() -> datetime:
        async with store._transaction() as conn:
            row = await (await conn.execute("SELECT lease_until FROM exports WHERE export_id = %s", (export_id,))).fetchone()
        assert row is not None and row[0] is not None, "no run holds the export"
        return row[0]

    portal = client.portal
    assert portal is not None
    return portal.call(read)


def _every_connection(client: TestClient, store: AnnotatorStore) -> list[Any]:
    """Every connection of the store's pool, taken; the test gives them back."""
    portal = client.portal
    assert portal is not None
    return [portal.call(store._pool.getconn) for _ in range(store._pool.max_size)]


def _publish_rows(client: TestClient, store: AnnotatorStore, project_id: str) -> list[dict[str, Any]]:
    """The rows a lakehouse publish of the project writes, less the two that name the publish itself."""
    portal = client.portal
    assert portal is not None
    project = _project(client, store, project_id)
    items = [item.read() for item in portal.call(lambda: store.publish_part(project_id, "", inclusive=True, budget=1 << 20))]
    plan = planned(project, items, publish_id="0" * 32, published_at=datetime.now(UTC))
    return _without_publish(pa.Table.from_pylist(plan.rows, schema=PUBLISHED_LABELS_SCHEMA).to_pylist())


def _without_publish(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [{k: v for k, v in row.items() if k not in {"publish_id", "published_at"}} for row in rows]


def _target(client: TestClient, project_id: str, kind: str, location: str) -> str:
    answer = client.post(f"/projects/{project_id}/export-targets", json={"kind": kind, "location": location})
    assert answer.status_code == 201, answer.text
    return next(t["target_id"] for t in answer.json()["export_targets"] if t["location"] == location and t["kind"] == kind)


@pytest.mark.parametrize("slug", ["vasa", "notes#1", "a?b=c", "../x", "*", "x%2Fy", "two words"])
def test_a_lance_export_writes_the_rows_a_lakehouse_publish_writes_under_its_target_whatever_the_slug(
    exports: tuple[TestClient, AnnotatorStore], rustfs: RustfsServer, slug: str
) -> None:
    """A project's slug is free text; the table is named by a plain segment of it and the export's id, under the target."""
    client, store = exports
    project_id = _frozen(client, store, slug, painted=True)
    target_id = _target(client, project_id, "lance", GRANTED)

    answer = client.post(f"/projects/{project_id}/export-targets/{target_id}/exports")

    assert (answer.json()["state"], answer.json()["batches"]) == (ExportState.WRITING, 0), "the door waited for the export to be written"
    export = _ended(client, answer)
    assert (export["state"], export["rows"]) == (ExportState.WRITTEN, 4)
    assert re.fullmatch(rf"{re.escape(GRANTED)}/[a-z0-9-]{{1,48}}_{export['export_id'][:12]}\.lance", export["uri"]), export["uri"]
    table = lance.dataset(export["uri"], storage_options=rustfs.root_storage_options()).to_table()
    assert _without_publish(table.to_pylist()) == _publish_rows(client, store, project_id)
    assert set(table.column("publish_id").to_pylist()) == {export["export_id"]}
    assert table.schema.metadata[FORMAT_VERSION_KEY.encode()] == str(LABEL_FORMAT_VERSION).encode(), "the export names no label format version"
    assert table.schema.field("label").type == pa.dictionary(pa.int32(), pa.string()), "the export's class is not dictionary-encoded"
    assert table.select(["time_start", "time_end", "time_base_num", "time_base_den"]).to_pylist() == [
        {"time_start": 269_999, "time_end": 269_999, "time_base_num": 1, "time_base_den": 25}
    ] * 3 + [{"time_start": None, "time_end": None, "time_base_num": None, "time_base_den": None}], "the export holds a label's frame as publish does"
    # The painted mask is its run lengths beside the size they cover, as publish writes it, which pycocotools decodes.
    [ink] = [row for row in table.to_pylist() if row["shape_type"] == "mask"]
    assert (coco.decode({"size": [ink["mask_height"], ink["mask_width"]], "counts": ink["mask"]}) == PAINTED).all()


def test_a_resumed_export_whose_batch_landed_unanswered_writes_no_row_twice(
    exports: tuple[TestClient, AnnotatorStore], rustfs: RustfsServer, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """A batch Lance committed whose answer was lost: the run fails after the write, saying so on the export's record, and the
    resume finds the table as that batch left it, records it, and writes on from there. It is another person's who has it go
    on, and theirs from then on."""
    client, store = exports
    project_id = _frozen(client, store)
    target_id = _target(client, project_id, "lance", GRANTED)
    monkeypatch.setenv("ANNOTATOR_PUBLISH_BATCH_BYTES", "1")
    get_annotator_settings.cache_clear()
    sinks = MemorySinks()
    written = export_store.ExportSession.write
    calls: list[int] = []

    def lost_after_the_second(self: export_store.ExportSession, table: pa.Table, uri: str, *, batch: int) -> int:
        version = written(self, table, uri, batch=batch)
        calls.append(version)
        if len(calls) == 2:
            raise OSError("connection reset after the commit")
        return version

    monkeypatch.setattr(export_store.ExportSession, "write", lost_after_the_second)
    with sinks.of_this_process():
        failed = _ended(client, client.post(f"/projects/{project_id}/export-targets/{target_id}/exports"))
    caplog.clear()
    assert {labels["outcome"]: runs for labels, runs in sinks.points("workbench.exports") if runs} == {"failed": 1}
    assert [dict(span.attributes or {})["workbench.run.outcome"] for span in sinks.finished_spans() if span.name == "export"] == ["failed"]
    assert (failed["state"], failed["error"], failed["resumable"]) == (
        ExportState.FAILED,
        "Something went wrong in the workbench. If it happens again, tell whoever runs it. Resume goes on from where it stopped.",
        True,
    )
    assert (failed["batches"], failed["batches_written"]) == (3, 1)

    cast("FastAPI", client.app).dependency_overrides[current_subject] = lambda: "noor"
    with caplog.at_level("INFO", logger="workbench.audit"):
        resumed = _ended(client, client.post(f"/projects/{project_id}/exports/{failed['export_id']}/resume"))

    assert (resumed["state"], resumed["error"], len(calls)) == (ExportState.WRITTEN, None, 3)
    assert (resumed["started_by"], resumed["resumed_by"]) == (failed["started_by"], "noor")
    trail = [(r.__dict__["audit.action"], r.__dict__["audit.subject"]) for r in caplog.records if r.name == "workbench.audit"]
    assert trail == [("project.export_start", "noor"), ("project.export", "noor")], "the trail names another than who last started the export"
    table = lance.dataset(failed["uri"], storage_options=rustfs.root_storage_options()).to_table()
    assert _without_publish(table.to_pylist()) == _publish_rows(client, store, project_id)


def test_a_batch_that_lands_after_it_was_given_up_beside_its_resend_leaves_no_export_marked_written(
    exports: tuple[TestClient, AnnotatorStore], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Three batches of a row each: the second is given up unanswered, and lands just after the resumed run wrote it again.
    The table then holds as many rows as it would with the third, which was never written."""
    client, store = exports
    project_id = _frozen(client, store)
    monkeypatch.setenv("ANNOTATOR_PUBLISH_BATCH_BYTES", "1")
    get_annotator_settings.cache_clear()
    written = export_store.ExportSession.write
    given_up: list[Callable[[], int]] = []
    writes: list[int] = []

    def late(self: export_store.ExportSession, table: pa.Table, uri: str, *, batch: int) -> int:
        writes.append(batch)
        if writes == [0, 1]:
            given_up.append(lambda: written(self, table, uri, batch=batch))
            raise ServiceUnavailableError("The object store did not answer.")
        version = written(self, table, uri, batch=batch)
        if writes == [0, 1, 1]:
            given_up[0]()
        return version

    monkeypatch.setattr(export_store.ExportSession, "write", late)
    failed = _ended(client, client.post(f"/projects/{project_id}/export-targets/{_target(client, project_id, 'lance', GRANTED)}/exports"))
    resumed = _ended(client, client.post(f"/projects/{project_id}/exports/{failed['export_id']}/resume"))

    assert (failed["batches"], failed["resumable"], writes) == (3, True, [0, 1, 1])
    assert (resumed["state"], resumed["error"], resumed["resumable"]) == (
        ExportState.FAILED,
        "What this export wrote was changed by something else. Export again to start a new one.",
        False,
    )


def test_an_export_whose_place_is_no_longer_granted_offers_a_new_one_and_no_resume(
    exports: tuple[TestClient, AnnotatorStore], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Begun, and taken up once the workbench was deployed again with another grant."""
    client, store = exports
    project_id = _frozen(client, store)
    target_id = _target(client, project_id, "lance", GRANTED)
    portal = client.portal
    assert portal is not None
    portal.call(partial(store.begin_export, project_id, target_id=target_id, export_id="e" * 32, uri=f"{GRANTED}/vasa.lance", started_by="henry"))
    monkeypatch.setenv("ANNOTATOR_EXPORT_GRANTS", '["s3://workbench-exports/elsewhere"]')
    get_annotator_settings.cache_clear()

    runner = _another_runner(client, store)
    portal.call(runner.sweep)
    portal.call(runner.idle)

    [ended] = _exports(client, store, project_id)
    assert (ended.state, ended.error, ended.resumable) == (
        ExportState.FAILED,
        f"The workbench may not write to {GRANTED}. Choose a place under s3://workbench-exports/elsewhere. Export again to start a new one.",
        False,
    )


def test_a_run_waiting_on_the_store_past_its_lease_keeps_the_export(
    exports: tuple[TestClient, AnnotatorStore], rustfs: RustfsServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The store takes its time over a batch until the lease the run claimed has run out and a later one stands on the
    record: another replica finds nothing to claim, and the run ends its export."""
    client, store = exports
    portal = client.portal
    assert portal is not None
    project_id = _frozen(client, store)
    writing, answers = threading.Event(), threading.Event()
    written = export_store.ExportSession.write

    def slow(self: export_store.ExportSession, table: pa.Table, uri: str, *, batch: int) -> int:
        writing.set()
        assert answers.wait(60)
        return written(self, table, uri, batch=batch)

    monkeypatch.setattr(export_store.ExportSession, "write", slow)
    cast("FastAPI", client.app).state.runner = _another_runner(client, store)
    started = client.post(f"/projects/{project_id}/export-targets/{_target(client, project_id, 'lance', GRANTED)}/exports")
    export_id = started.json()["export_id"]
    assert writing.wait(30)
    first = _lease(store, client, export_id)
    while not (datetime.now(UTC) > first and _lease(store, client, export_id) > first):
        assert datetime.now(UTC) < first + timedelta(seconds=30), "the run renewed no lease while the store took its time"
        time.sleep(0.05)
    claimed_by_another = portal.call(_another_runner(client, store).sweep)
    answers.set()

    assert claimed_by_another == []
    assert _ended(client, started)["state"] == ExportState.WRITTEN


def test_an_export_whose_step_got_no_database_connection_is_taken_up_again_by_itself(
    exports: tuple[TestClient, AnnotatorStore], rustfs: RustfsServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Every connection is held while the store takes a batch: the run can neither record it nor say on the record that
    it failed, nor give its lease back. The export stays one that is being written, and once the lease lapsed a sweep
    finishes it, with no row twice."""
    client, store = exports
    project_id = _frozen(client, store)
    pool, held = store._pool, list[Any]()
    portal = client.portal
    assert portal is not None
    written = export_store.ExportSession.write

    def every_connection_taken_meanwhile(self: export_store.ExportSession, table: pa.Table, uri: str, *, batch: int) -> int:
        version = written(self, table, uri, batch=batch)
        held.extend(_every_connection(client, store))
        monkeypatch.setattr(pool, "timeout", 0.05)
        return version

    runner = _another_runner(client, store)
    cast("FastAPI", client.app).state.runner = runner
    with monkeypatch.context() as patched:
        patched.setattr(export_store.ExportSession, "write", every_connection_taken_meanwhile)
        started = client.post(f"/projects/{project_id}/export-targets/{_target(client, project_id, 'lance', GRANTED)}/exports")
        portal.call(runner.idle)
    monkeypatch.setattr(pool, "timeout", 30.0)
    for connection in held:
        portal.call(pool.putconn, connection)
    [stopped] = _exports(client, store, project_id)
    until = _lease(store, client, stopped.export_id)
    while datetime.now(UTC) <= until:
        time.sleep(0.05)

    taken_up = portal.call(runner.sweep)

    assert (stopped.state, stopped.batches_written) == (ExportState.WRITING, 0)
    assert taken_up == [stopped.export_id]
    assert _ended(client, started)["state"] == ExportState.WRITTEN
    table = lance.dataset(stopped.uri, storage_options=rustfs.root_storage_options()).to_table()
    assert _without_publish(table.to_pylist()) == _publish_rows(client, store, project_id)


def test_an_export_whose_last_step_the_database_cancelled_says_so_on_its_record_and_is_resumed(
    exports: tuple[TestClient, AnnotatorStore], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Every row is written when the step marking the export written is cancelled: the record does not say that nothing was
    changed, and the export can be resumed at once."""
    client, store = exports
    project_id = _frozen(client, store)
    change_export = store.change_export

    async def cancelled_at_the_end(export_id: str, owner: str, change: Any, *, wrote: bool = False) -> ProjectExport:
        def judged(export: ProjectExport, now: datetime) -> None:
            change(export, now)
            if export.state is ExportState.WRITTEN:
                raise StatementCancelled("the annotator's database stopped this request. Nothing was changed; try again.")

        return await change_export(export_id, owner, judged, wrote=wrote)

    with monkeypatch.context() as patched:
        patched.setattr(store, "change_export", cancelled_at_the_end)
        stopped = _ended(client, client.post(f"/projects/{project_id}/export-targets/{_target(client, project_id, 'lance', GRANTED)}/exports"))

    assert (stopped["state"], stopped["error"]) == (
        ExportState.FAILED,
        "The workbench's own database was too busy for a step of this export. Resume goes on from where it stopped.",
    )
    resumed = _ended(client, client.post(f"/projects/{project_id}/exports/{stopped['export_id']}/resume"))
    assert resumed["state"] == ExportState.WRITTEN


def test_a_run_whose_lease_lapsed_mid_write_and_the_run_that_took_over_leave_no_export_marked_written(
    exports: tuple[TestClient, AnnotatorStore], rustfs: RustfsServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A run that renews no lease stalls in its last batch; another replica takes the export up once the lease lapsed, and
    both find the table as the batch before left it and both append. Neither may mark the export written: the stalled run is
    fenced, and the other's lands a version too late, which no later run can mend."""
    client, store = exports
    project_id = _frozen(client, store)
    target_id = _target(client, project_id, "lance", GRANTED)
    monkeypatch.setenv("ANNOTATOR_PUBLISH_BATCH_BYTES", "1")
    get_annotator_settings.cache_clear()
    portal = client.portal
    assert portal is not None
    sessions: list[int] = []
    stalled_waiting, other_reading, stalled_wrote = threading.Event(), threading.Event(), threading.Event()
    written = export_store.ExportSession.write

    def interleaved(self: export_store.ExportSession, table: pa.Table, uri: str, *, batch: int) -> int:
        sessions.append(id(self)) if id(self) not in sessions else None
        if id(self) == sessions[0] and batch == 2:
            stalled_waiting.set()
            assert other_reading.wait(30)
            version = written(self, table, uri, batch=batch)
            stalled_wrote.set()
            return version
        if id(self) != sessions[0]:
            other_reading.set()
            assert stalled_wrote.wait(30)
        return written(self, table, uri, batch=batch)

    monkeypatch.setattr(export_store.ExportSession, "write", interleaved)
    # The stalled run stands for a process that stopped renewing: its heartbeat never beats within the test.
    stalled, other = _another_runner(client, store, heartbeat=3600), _another_runner(client, store, lease=300)
    cast("FastAPI", client.app).state.runner = stalled
    started = client.post(f"/projects/{project_id}/export-targets/{target_id}/exports")
    export_id = started.json()["export_id"]
    assert stalled_waiting.wait(30)
    held_while_live = portal.call(other.sweep)
    until = _lease(store, client, export_id)
    while datetime.now(UTC) <= until:
        time.sleep(0.05)

    taken_over = portal.call(other.sweep)
    portal.call(other.idle)
    kept = _ended(client, started)

    assert (held_while_live, taken_over) == ([], [export_id])
    assert kept["state"] == ExportState.FAILED
    assert kept["error"] == "What this export wrote was changed by something else. Export again to start a new one."
    refused = client.post(f"/projects/{project_id}/exports/{export_id}/resume")
    assert (refused.status_code, refused.json()["detail"]) == (409, kept["error"]), refused.text


def test_one_export_at_a_time_is_written_to_a_place_and_the_project_read_shows_its_last_five(
    exports: tuple[TestClient, AnnotatorStore], monkeypatch: pytest.MonkeyPatch
) -> None:
    """A second click while the first export is being written starts no second one, nor does a resume of an older one to
    the same place; a target elsewhere is exported to meanwhile. The read answers what the Publish screen shows, and no
    batch's digest."""
    client, store = exports
    project_id = _frozen(client, store)
    target_id, other_id = _target(client, project_id, "lance", GRANTED), _target(client, project_id, "huggingface", GRANTED)
    to = f"/projects/{project_id}/export-targets/{target_id}/exports"
    answers = threading.Event()
    written = export_store.ExportSession.write

    def fails(self: export_store.ExportSession, table: pa.Table, uri: str, *, batch: int) -> int:
        raise ServiceUnavailableError("The object store did not answer.")

    def slow(self: export_store.ExportSession, table: pa.Table, uri: str, *, batch: int) -> int:
        assert answers.wait(60)
        return written(self, table, uri, batch=batch)

    with monkeypatch.context() as patched:
        patched.setattr(export_store.ExportSession, "write", fails)
        failed = _ended(client, client.post(to))
    monkeypatch.setattr(export_store.ExportSession, "write", slow)

    first = client.post(to)
    second, resumed, elsewhere = (
        client.post(to),
        client.post(f"/projects/{project_id}/exports/{failed['export_id']}/resume"),
        client.post(f"/projects/{project_id}/export-targets/{other_id}/exports"),
    )
    answers.set()

    assert failed["error"] == "The object store did not answer. Resume goes on from where it stopped."
    said = "An export to this place is being written now. Wait until it ends, then export again."
    assert [(a.status_code, a.json().get("detail")) for a in (first, second, resumed, elsewhere)] == [(202, None), (409, said), (409, said), (202, None)]
    _ended(client, elsewhere)
    later = [_ended(client, client.post(to))["export_id"] for _ in range(3)]
    shown = client.get(f"/projects/{project_id}").json()["recent_exports"]
    assert [export["export_id"] for export in shown] == [first.json()["export_id"], elsewhere.json()["export_id"], *later]
    assert shown[-1] == {
        "export_id": later[-1],
        "kind": "lance",
        "location": GRANTED,
        "uri": f"{GRANTED}/vasa_{later[-1][:12]}.lance",
        "state": "written",
        "exported_at": shown[-1]["exported_at"],
        "started_by": shown[-1]["started_by"],
        "resumed_by": None,
        "items": 3,
        "items_read": 0,
        "batches": 1,
        "batches_written": 1,
        "rows": 3,
        "error": None,
        "resumable": True,
    }
    again = client.post(f"/projects/{project_id}/exports/{later[-1]}/resume")
    assert (again.status_code, again.json()["detail"]) == (409, "This export was written to its end already.")


def test_an_export_to_a_store_that_never_answers_ends_and_its_record_says_so_without_the_address(
    exports: tuple[TestClient, AnnotatorStore], monkeypatch: pytest.MonkeyPatch, rustfs: RustfsServer, caplog: pytest.LogCaptureFixture
) -> None:
    """The store takes every connection and answers none, as one behind a broken network does; only its STS answers. Each
    request is given up after its bound, shortened here, and the address is in the log alone."""
    client, store = exports
    project_id = _frozen(client, store)
    target_id = _target(client, project_id, "lance", GRANTED)
    with socket.socket() as silent:
        silent.bind(("127.0.0.1", 0))
        silent.listen(64)
        address = f"http://127.0.0.1:{silent.getsockname()[1]}"
        monkeypatch.setenv("ANNOTATOR_EXPORT_STORE_URL", address)
        monkeypatch.setenv("ANNOTATOR_EXPORT_STORE_STS_URL", rustfs.url)
        get_annotator_settings.cache_clear()
        monkeypatch.setattr(export_store, "_REQUEST_TIMEOUT_S", 0.1)

        started = client.post(f"/projects/{project_id}/export-targets/{target_id}/exports")
        runner = cast("FastAPI", client.app).state.runner

        async def ends_within(seconds: float) -> bool:
            # Waited beside it and not cancelled: a run told to stop waits for the very write that hangs.
            ended, _ = await asyncio.wait({asyncio.ensure_future(runner.idle())}, timeout=seconds)
            return bool(ended)

        assert client.portal is not None
        assert client.portal.call(ends_within, 60), "the run still waits for a store that never answers"

    ended = _ended(client, started)
    assert (ended["state"], ended["error"]) == (ExportState.FAILED, "The object store did not answer. Resume goes on from where it stopped.")
    assert address in caplog.text, "the log does not say which store did not answer"


def test_a_hugging_face_export_loads_with_datasets_as_its_card_says(exports: tuple[TestClient, AnnotatorStore], rustfs: RustfsServer) -> None:
    """Loaded the way a training script loads it: the card's call, in an environment of its own with `datasets`, the
    store's address and keys in its environment; a painted mask loads as the run lengths the card decodes."""
    client, store = exports
    project_id = _frozen(client, store, painted=True)
    target_id = _target(client, project_id, "huggingface", GRANTED)

    answer = client.post(f"/projects/{project_id}/export-targets/{target_id}/exports")

    folder = _ended(client, answer)["uri"]
    bucket, _, key = folder.removeprefix("s3://").partition("/")
    card = rustfs.root_client().get_object(Bucket=bucket, Key=f"{key}/README.md")["Body"].read().decode()
    call = f'load_dataset("lance", data_files={{"train": "{folder}/data/train.lance/**"}}, split="train", streaming=True)'
    assert call in card
    assert f"label format version {LABEL_FORMAT_VERSION} (`{FORMAT_VERSION_KEY}`" in card, "the card names no label format version"
    table = lance.dataset(f"{folder}/data/train.lance", storage_options=rustfs.root_storage_options())
    assert table.schema.metadata[FORMAT_VERSION_KEY.encode()] == str(LABEL_FORMAT_VERSION).encode(), "the export's table names no label format version"
    rows = sorted(training_script_load(call, rustfs.root_environment()), key=lambda row: (row["task_id"], row["annotation_id"] or ""))
    said = ["task_id", "item_dataset", "item_keys", "label", "shape_type", "accepted_kind", "accepted_by", "annotated_by", "model_id", "model_version"]
    published = sorted(_publish_rows(client, store, project_id), key=lambda row: (row["task_id"], row["annotation_id"] or ""))
    assert [{k: row[k] for k in said} for row in rows] == [{k: row[k] for k in said} for row in published]
    assert sorted(str(row["model_version"]) for row in rows) == ["None", "None", "v7", "v7"]
    [ink] = [row for row in rows if row["shape_type"] == "mask"]
    assert (coco.decode({"size": [ink["mask_height"], ink["mask_width"]], "counts": ink["mask"]}) == PAINTED).all()


def test_an_export_the_workbench_may_not_make_is_refused_in_plain_words(exports: tuple[TestClient, AnnotatorStore], rustfs: RustfsServer) -> None:
    """Outside the deployment's grant, refused when it is named; inside it but not granted by the store, the store's
    AccessDenied on the export's record in the same words, and nothing written; of a project whose items are not all terminal,
    refused as its publish is, before any export is recorded."""
    client, store = exports
    project_id = _frozen(client, store)
    unsettled = _frozen(client, store, slug="minutes", settled=False)
    early = client.post(f"/projects/{unsettled}/export-targets/{_target(client, unsettled, 'lance', GRANTED)}/exports")
    empty = AnnotationProject(tenant="acme", slug="empty", state=ProjectState.FROZEN)
    portal = client.portal
    assert portal is not None
    portal.call(store.create_project, empty)
    hollow = client.post(f"/projects/{empty.project_id}/export-targets/{_target(client, empty.project_id, 'lance', GRANTED)}/exports")

    outside = client.post(f"/projects/{project_id}/export-targets", json={"kind": "lance", "location": "s3://workbench-exports/elsewhere"})
    target_id = _target(client, project_id, "huggingface", NOT_GRANTED_BY_THE_STORE)
    refused = _ended(client, client.post(f"/projects/{project_id}/export-targets/{target_id}/exports"))

    assert outside.status_code == 403
    assert outside.json()["detail"] == (
        f"The workbench may not write to s3://workbench-exports/elsewhere. Choose a place under {GRANTED} or {NOT_GRANTED_BY_THE_STORE}."
    )
    assert refused["state"] == ExportState.FAILED
    assert refused["error"] == (
        f"The workbench may not write to {NOT_GRANTED_BY_THE_STORE}. Ask whoever runs the object store to allow it. Resume goes on from where it stopped."
    )
    assert rustfs.root_client().list_objects_v2(Bucket="not-granted").get("KeyCount") == 0
    assert (early.status_code, early.json()["detail"]) == (409, "Every item must be accepted or skipped before the project is exported. 2 of 3 are.")
    assert _exports(client, store, unsettled) == []
    assert (hollow.status_code, hollow.json()["detail"]) == (409, "The project has no items to export.")
    assert _exports(client, store, empty.project_id) == []


def test_the_project_read_says_whether_this_deployment_exports_and_where(exports: tuple[TestClient, AnnotatorStore], monkeypatch: pytest.MonkeyPatch) -> None:
    """The panel offers a target only where this deployment can export, among the locations it was granted; with no
    store, or with a store and no grant, the read says so, and a target named anyway is refused in words that name no
    setting."""
    client, store = exports
    project_id = _frozen(client, store)

    with_store = client.get(f"/projects/{project_id}").json()["exports"]
    monkeypatch.setenv("ANNOTATOR_EXPORT_GRANTS", "[]")
    get_annotator_settings.cache_clear()
    ungranted = client.get(f"/projects/{project_id}").json()["exports"]
    nowhere = client.post(f"/projects/{project_id}/export-targets", json={"kind": "lance", "location": GRANTED})
    monkeypatch.delenv("ANNOTATOR_EXPORT_STORE_URL")
    get_annotator_settings.cache_clear()
    without = client.get(f"/projects/{project_id}").json()["exports"]
    refused = client.post(f"/projects/{project_id}/export-targets", json={"kind": "lance", "location": GRANTED})

    assert with_store == {"store": True, "grants": [GRANTED, NOT_GRANTED_BY_THE_STORE]}
    assert ungranted == {"store": True, "grants": []}
    assert (nowhere.status_code, nowhere.json()["detail"]) == (
        403,
        f"The workbench may not write to {GRANTED}. Whoever runs the workbench can grant it a place to export to.",
    )
    assert without == {"store": False, "grants": []}
    assert (refused.status_code, refused.json()["detail"]) == (
        409,
        "This deployment has no object store to export to. Whoever runs the workbench can give it one.",
    )
