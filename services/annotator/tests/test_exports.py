"""Exports to an S3 location a project names (ADR 0039), over the annotator's doors, against a real RustFS whose STS takes
the test cluster's ServiceAccount tokens (`tests.rustfs`): a Lance table, a Hugging Face–layout dataset `datasets` loads,
and the refusal of a location the workbench was not granted, whether the deployment's grant or the store refuses it.

The project's state is rows in a PostgreSQL database of the test's own; nothing is stood in.
"""

from __future__ import annotations

import re
import threading
import time
from collections.abc import Callable, Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import lance
import numpy as np
import pyarrow as pa
import pycocotools.mask as coco
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from annotator.api.v1.endpoints.exports import router as exports_router
from annotator.api.v1.endpoints.projects import router as projects_router
from annotator.core.config import get_annotator_settings
from annotator.projects import export_store
from annotator.projects import exports as export_runs
from annotator.projects.issued import IssuedProposal, answered
from annotator.projects.label_format import FORMAT_VERSION_KEY, LABEL_FORMAT_VERSION
from annotator.projects.models import AnnotationProject, Draft, ExportState, Link, ProjectExport, ProjectState, Shape, Task
from annotator.projects.publish import PUBLISHED_LABELS_SCHEMA, build_plan
from annotator.state.store import AnnotatorStore, StatementCancelled
from tests.identity import ServiceAccountIssuer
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


def _lease(client: TestClient, store: AnnotatorStore, project_id: str) -> datetime:
    """Until when the run holding the project's last export holds it, on the store's record."""
    until = _project(client, store, project_id).exports[-1].lease_until
    assert until is not None, "no run holds the export"
    return until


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
    material = portal.call(store.publish_material, project_id)
    plan = build_plan(project, material, publish_id="0" * 32, published_at=datetime.now(UTC))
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

    assert answer.status_code == 201, answer.text
    export = answer.json()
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
    exports: tuple[TestClient, AnnotatorStore], rustfs: RustfsServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A batch Lance committed whose answer was lost: the run fails after the write, and the resume finds the table holding
    the batch's end, records it, and writes on from there. The resumed run's write is held until the lease its claim set
    has run out on the store's record and a later one stands there, so it ends written only because it renewed its
    lease while the store took its time."""
    client, store = exports
    project_id = _frozen(client, store)
    target_id = _target(client, project_id, "lance", GRANTED)
    monkeypatch.setenv("ANNOTATOR_PUBLISH_BATCH_BYTES", "1")
    monkeypatch.setenv("ANNOTATOR_EXPORT_LEASE_SECONDS", str(LEASE))
    get_annotator_settings.cache_clear()
    sinks = MemorySinks()
    written = export_store.ExportSession.write
    calls: list[int] = []
    resumed_writing, store_answers = threading.Event(), threading.Event()

    def lost_after_the_second(self: export_store.ExportSession, table: pa.Table, uri: str, *, create: bool) -> int:
        if len(calls) == 2:
            resumed_writing.set()
            assert store_answers.wait(60)
        version = written(self, table, uri, create=create)
        calls.append(version)
        if len(calls) == 2:
            raise OSError("connection reset after the commit")
        return version

    monkeypatch.setattr(export_store.ExportSession, "write", lost_after_the_second)
    with sinks.of_this_process():
        failed = client.post(f"/projects/{project_id}/export-targets/{target_id}/exports")
    assert failed.status_code == 503
    assert {labels["outcome"]: runs for labels, runs in sinks.points("workbench.exports") if runs} == {"failed": 1}
    assert [(span.name, dict(span.attributes or {})["workbench.run.outcome"]) for span in sinks.finished_spans() if span.parent is None] == [
        ("export", "failed")
    ]
    record = _project(client, store, project_id).exports[-1]
    assert (record.state, record.batches_written) == (ExportState.FAILED, 1)

    answers: dict[str, Any] = {}
    resuming = threading.Thread(target=lambda: answers.update(resumed=client.post(f"/projects/{project_id}/exports/{record.export_id}/resume")))
    resuming.start()
    assert resumed_writing.wait(30)
    held = _lease(client, store, project_id)
    # The store answers once the lease read here has run out and a later one stands; a run that renews nothing is
    # answered a lease later, and is fenced.
    while not (datetime.now(UTC) > held and (_lease(client, store, project_id) > held or datetime.now(UTC) > held + timedelta(seconds=LEASE))):
        time.sleep(0.05)
    store_answers.set()
    resuming.join(60)

    resumed = answers["resumed"]
    assert resumed.status_code == 200, resumed.text
    assert (resumed.json()["state"], len(calls)) == (ExportState.WRITTEN, 3)
    table = lance.dataset(record.uri, storage_options=rustfs.root_storage_options()).to_table()
    assert _without_publish(table.to_pylist()) == _publish_rows(client, store, project_id)


def test_an_export_whose_step_got_no_database_connection_says_to_resume_it_and_is_resumed(
    exports: tuple[TestClient, AnnotatorStore], rustfs: RustfsServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Every connection is held while the store takes a batch: the run cannot record it, and the person is told that the
    export stopped, and when to resume it, since the run could not say on the record that it failed either."""
    client, store = exports
    project_id = _frozen(client, store)
    target_id = _target(client, project_id, "lance", GRANTED)
    monkeypatch.setenv("ANNOTATOR_EXPORT_LEASE_SECONDS", str(LEASE))
    get_annotator_settings.cache_clear()
    pool, held = store._pool, list[Any]()
    portal = client.portal
    assert portal is not None
    written = export_store.ExportSession.write

    def every_connection_taken_meanwhile(self: export_store.ExportSession, table: pa.Table, uri: str, *, create: bool) -> int:
        version = written(self, table, uri, create=create)
        held.extend(_every_connection(client, store))
        monkeypatch.setattr(pool, "timeout", 0.05)
        return version

    with monkeypatch.context() as patched:
        patched.setattr(export_store.ExportSession, "write", every_connection_taken_meanwhile)
        stopped = client.post(f"/projects/{project_id}/export-targets/{target_id}/exports")
    monkeypatch.setattr(pool, "timeout", 30.0)
    for connection in held:
        portal.call(pool.putconn, connection)

    assert (stopped.status_code, stopped.headers.get("retry-after")) == (503, str(LEASE)), stopped.text
    record = _project(client, store, project_id).exports[-1]
    assert stopped.json()["detail"] == (
        f"export {record.export_id} stopped before its end, the annotator's database not having taken a step of it: "
        f"resume it in {LEASE} s, once this run's hold on it has lapsed"
    )
    held_until = _lease(client, store, project_id)
    while datetime.now(UTC) <= held_until:
        time.sleep(0.05)
    resumed = client.post(f"/projects/{project_id}/exports/{record.export_id}/resume")
    assert (resumed.status_code, resumed.json()["state"]) == (200, ExportState.WRITTEN), resumed.text
    table = lance.dataset(record.uri, storage_options=rustfs.root_storage_options()).to_table()
    assert _without_publish(table.to_pylist()) == _publish_rows(client, store, project_id)


def test_an_export_whose_last_step_the_database_cancelled_says_so_on_its_record_and_is_resumed(
    exports: tuple[TestClient, AnnotatorStore], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Every row is written when the step marking the export written is cancelled: neither the answer nor the record says that
    nothing was changed, and the export can be resumed at once."""
    client, store = exports
    project_id = _frozen(client, store)
    target_id = _target(client, project_id, "lance", GRANTED)
    end = export_runs._end

    def cancelled_once(export: ProjectExport, now: datetime, state: ExportState, **said: Any) -> None:
        if state is ExportState.WRITTEN:
            raise StatementCancelled("the annotator's database stopped this request. Nothing was changed; try again.")
        end(export, now, state, **said)

    with monkeypatch.context() as patched:
        patched.setattr(export_runs, "_end", cancelled_once)
        stopped = client.post(f"/projects/{project_id}/export-targets/{target_id}/exports")

    record = _project(client, store, project_id).exports[-1]
    said = "stopped before its end, the annotator's database not having taken a step of it"
    assert (stopped.status_code, stopped.json()["detail"]) == (503, f"export {record.export_id} {said}: resume it")
    assert (record.state, record.error) == (ExportState.FAILED, said)
    resumed = client.post(f"/projects/{project_id}/exports/{record.export_id}/resume")
    assert (resumed.status_code, resumed.json()["state"]) == (200, ExportState.WRITTEN), resumed.text


def test_a_run_whose_lease_lapsed_mid_write_and_the_run_resuming_it_leave_no_export_marked_written(
    exports: tuple[TestClient, AnnotatorStore], rustfs: RustfsServer, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A run that cannot renew its lease stalls in its last batch; the export is resumed once the lease lapsed, and both
    runs read the table at the batch's start and both append. Neither may mark the export written: the stalled run is
    fenced, and the resumed one finds more rows than the export planned."""
    client, store = exports
    project_id = _frozen(client, store)
    target_id = _target(client, project_id, "lance", GRANTED)
    monkeypatch.setenv("ANNOTATOR_PUBLISH_BATCH_BYTES", "1")
    monkeypatch.setenv("ANNOTATOR_EXPORT_LEASE_SECONDS", str(LEASE))
    get_annotator_settings.cache_clear()
    owners: list[str] = []
    renew = AnnotatorStore.renew_export

    async def first_run_cannot_renew(self: AnnotatorStore, project_id: str, export_id: str, owner: str, lease_seconds: int) -> ProjectExport:
        owners.append(owner) if owner not in owners else None
        if owner == owners[0]:
            raise ServiceUnavailableError("the database did not answer")
        return await renew(self, project_id, export_id, owner, lease_seconds)

    sessions: list[int] = []
    stalled_waiting, resumed_reading, stalled_wrote = threading.Event(), threading.Event(), threading.Event()
    written = export_store.ExportSession.write

    def interleaved(self: export_store.ExportSession, table: pa.Table, uri: str, *, create: bool) -> int:
        sessions.append(id(self)) if id(self) not in sessions else None
        held = self.table_rows(uri)
        if id(self) == sessions[0] and held is not None and held[1] == 2:
            stalled_waiting.set()
            assert resumed_reading.wait(30)
            version = written(self, table, uri, create=create)
            stalled_wrote.set()
            return version
        if id(self) != sessions[0]:
            resumed_reading.set()
            assert stalled_wrote.wait(30)
        return written(self, table, uri, create=create)

    monkeypatch.setattr(AnnotatorStore, "renew_export", first_run_cannot_renew)
    monkeypatch.setattr(export_store.ExportSession, "write", interleaved)
    answers: dict[str, Any] = {}
    stalled = threading.Thread(target=lambda: answers.update(stalled=client.post(f"/projects/{project_id}/export-targets/{target_id}/exports")))
    stalled.start()
    assert stalled_waiting.wait(30)
    # The stalled run renews nothing, so its lease on the record is the one it took: resumed once that has run out.
    held = _lease(client, store, project_id)
    while datetime.now(UTC) <= held:
        time.sleep(0.05)
    record = _project(client, store, project_id).exports[-1]

    resumed = client.post(f"/projects/{project_id}/exports/{record.export_id}/resume")
    stalled.join(30)

    assert (answers["stalled"].status_code, resumed.status_code) == (409, 409), (answers["stalled"].text, resumed.text)
    kept = _project(client, store, project_id).exports[-1]
    assert kept.state is ExportState.FAILED
    assert kept.error is not None and "holds 4 rows, not the 3 this export planned" in kept.error


def test_a_hugging_face_export_loads_with_datasets_as_its_card_says(exports: tuple[TestClient, AnnotatorStore], rustfs: RustfsServer) -> None:
    """Loaded the way a training script loads it: the card's call, in an environment of its own with `datasets`, the
    store's address and keys in its environment; a painted mask loads as the run lengths the card decodes."""
    client, store = exports
    project_id = _frozen(client, store, painted=True)
    target_id = _target(client, project_id, "huggingface", GRANTED)

    answer = client.post(f"/projects/{project_id}/export-targets/{target_id}/exports")

    assert answer.status_code == 201, answer.text
    folder = answer.json()["uri"]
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
    AccessDenied answered in the same words, and nothing written; of a project whose items are not all terminal,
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
    refused = client.post(f"/projects/{project_id}/export-targets/{target_id}/exports")

    assert outside.status_code == 403
    assert outside.json()["detail"] == (
        f"the workbench was not granted s3://workbench-exports/elsewhere: this deployment may export under {GRANTED} and {NOT_GRANTED_BY_THE_STORE} only"
    )
    assert refused.status_code == 403
    assert refused.json()["detail"].startswith(f"the workbench was not granted {NOT_GRANTED_BY_THE_STORE}: the store refused")
    assert rustfs.root_client().list_objects_v2(Bucket="not-granted").get("KeyCount") == 0
    assert _project(client, store, project_id).exports[-1].state is ExportState.FAILED
    assert (early.status_code, early.json()["detail"]) == (409, "every item must be accepted or skipped before the project is exported: 2 of 3 are")
    assert _project(client, store, unsettled).exports == []
    assert (hollow.status_code, hollow.json()["detail"]) == (409, "the project has no items to export")
    assert _project(client, store, empty.project_id).exports == []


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
    assert (nowhere.status_code, nowhere.json()["detail"]) == (403, f"the workbench was not granted {GRANTED}: this deployment may export nowhere")
    assert without == {"store": False, "grants": []}
    assert (refused.status_code, refused.json()["detail"]) == (409, "this deployment has no object store to export to")
