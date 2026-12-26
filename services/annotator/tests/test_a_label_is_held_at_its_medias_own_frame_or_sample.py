"""A label's time is a whole number in its media's own time base, a frame of a film or a sample of a recording, which the
item's dataset declares; it reads back as that frame or sample through the save, the wire table the canvas reads and
the table a publish writes.

Driven through the canvas's save and read doors (the state store on a real PostgreSQL) on a dataset of a directory
catalog whose documents table holds each item's time base in two int32 columns its descriptor names, and a publish over
the catalog's doors of a stand-in lakehouse, read back with stock pylance. Float32 seconds, the format before, cannot
hold either: frame 269,999 of a 25 fps film is 10,799.96 s, which float32 holds as 10,799.9599609375 s, inside frame
269,998; sample 518,399,999 at 48 kHz reads back as sample 518,400,000 (measured, numpy 2, 2026-12-09).
"""

from __future__ import annotations

import functools
import json
from collections.abc import Callable, Generator, Iterable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast
from urllib.parse import quote

import lance
import pyarrow as pa
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from lance_namespace import CreateNamespaceRequest

from annotator.annotations.router import router as annotations_router
from annotator.api.v1.endpoints import tasks
from annotator.core.config import AnnotatorSettings
from annotator.projects import lakehouse as lakehouse_module
from annotator.projects.lakehouse import CatalogPublisher
from annotator.projects.models import AnnotationProject, ItemSource, MediaKind, MediaRef, Shape, Task, TaskState
from annotator.projects.saga import run_publish
from services.annotator.tests.conftest import WORK_DATASET, WORK_DOC, WORK_QUERY, WORK_UNIT, unit_path, work_sources
from tests.identity import ServiceAccountIssuer
from tests.media_catalog import namespace_client, write_table
from tests.stand_in_lakehouse import StandInLakehouse, stand_in_lakehouse
from workbench.lancekit.catalog import connect_catalog
from workbench.media.state import AppState
from workbench.media_time import MICROSECONDS, TimeBase


if TYPE_CHECKING:
    from lance.dataset import AlterColumn


TARGET = "annotations$acme"
#: The columns that say when a label is: its first and last unit, and the unit's length in seconds as a fraction.
TIME = ["time_start", "time_end", "time_base_num", "time_base_den"]
FILM, RECORDING = TimeBase(num=1, den=25), TimeBase(num=1, den=48_000)


@pytest.fixture
def lakehouse(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, cluster: ServiceAccountIssuer) -> Iterator[StandInLakehouse]:
    """The stand-in lakehouse holding the publish warehouse, admitting the cluster's ServiceAccount tokens, as Sjöbod does."""
    monkeypatch.setattr(lakehouse_module, "WRITE_BACKOFF_S", 0.0)
    with stand_in_lakehouse(tmp_path / "lakehouse", cluster) as running:
        connect_catalog(running.inside, token=None).create_namespace(CreateNamespaceRequest(id=["annotations"]))
        yield running


def _description(kind: MediaKind, time_base: dict[str, str] | None) -> dict[str, object]:
    """What `WORK_DATASET`'s pipeline stamps it with: its items' key, and its documents, whose time base the columns
    ``time_base`` names say."""
    document = {"table": "documents", "media_blob": "media", "kind": kind, **({"time_base": time_base} if time_base else {})}
    return {"identity": {"key_fields": ["doc_id", "speech_id", "chunk_id"]}, "document": document}


@contextmanager
def _labeling(
    state_app: Callable[..., FastAPI], root: Path, kind: MediaKind, base: TimeBase | None, held: list[Shape], doc: str = WORK_DOC
) -> Generator[TestClient]:
    """The canvas's doors on `WORK_DATASET`, whose one document ``doc`` is a ``kind`` with the time base ``base`` in its row
    (its descriptor names no time base when ``base`` is None), and task t1 of project p1 on its unit, claimed by `anon`,
    its draft holding ``held``."""
    documents = pa.table(
        {
            "doc_id": [doc],
            "media": lance.blob_array([b"media"]),
            "rate_num": pa.array([base.num if base else None], pa.int32()),
            "rate_den": pa.array([base.den if base else None], pa.int32()),
        },
        schema=pa.schema([pa.field("doc_id", pa.utf8()), lance.blob_field("media"), pa.field("rate_num", pa.int32()), pa.field("rate_den", pa.int32())]),
    )
    write_table(root, ["acme", "proj1", "documents"], documents)
    chunks = pa.table({"doc_id": [doc], "speech_id": pa.array([0], pa.int64()), "chunk_id": pa.array([19], pa.int64())})
    write_table(root, ["acme", "proj1", "chunks"], chunks, descriptor=_description(kind, {"num": "rate_num", "den": "rate_den"} if base else None))
    app = state_app(annotations_router, tasks.router)
    app.state.resources = AppState(settings=AnnotatorSettings.model_validate({"WORKBENCH_SOURCES": work_sources(root)}))
    with TestClient(app) as client:
        store, portal = app.state.store, client.portal
        assert portal is not None, "the client is not running the app"
        portal.call(store.create_project, AnnotationProject(project_id="p1", tenant="acme", slug="p1"))
        source = ItemSource(kind="chunks", keys=[f"{quote(doc, safe='')}/0/19"], where=WORK_DATASET)
        task = Task(task_id="t1", project_id="p1", state=TaskState.CLAIMED, assignee="anon", source=source, media=MediaRef(kind=kind))
        portal.call(store.send_tasks, "p1", [task])
        if held:
            portal.call(functools.partial(store.change_draft, "t1", author="anon", change=lambda _current, _now: (held, []), base_revision=0))
        yield client


def _publish(client: TestClient, lakehouse: StandInLakehouse) -> pa.Table:
    """Submit, accept and publish project p1, and the table the publish wrote."""
    store, portal = cast("FastAPI", client.app).state.store, client.portal
    assert portal is not None, "the client is not running the app"
    for event, actor in (("submit", "anon"), ("accept", "carol")):
        portal.call(functools.partial(store.fire_task, "t1", event=event, actor=actor))
    for event in ("open", "freeze", "publish"):
        portal.call(functools.partial(store.fire_project, "p1", event=event, actor="meg", target_namespace=TARGET if event == "publish" else None))
    token = lakehouse.projected("workbench-annotator", lakehouse.root.parent / "annotator-token" / "token")
    publisher = CatalogPublisher(lakehouse.url, source="lake", session=lance.Session(), originator="meg", token=token.read)
    out = portal.call(
        functools.partial(
            run_publish, store=store, project_id="p1", publisher=publisher, namespace=TARGET, subject="meg", batch_bytes=1 << 24, key_trusted_seconds=82_800.0
        )
    )
    return lakehouse.table(out.table_id).to_table()


def _times(table: pa.Table) -> tuple[dict[str, pa.DataType | None], dict[str, dict[str, Any]]]:
    """The table's time columns' types, and each row's times by its id: what a reader holding only the table reads."""
    types = {name: table.schema.field(name).type if name in table.schema.names else None for name in TIME}
    ids = "id" if "id" in table.schema.names else "annotation_id"
    return types, {row[ids]: {name: row.get(name) for name in TIME} for row in table.to_pylist()}


def _migrated(unit: int) -> Shape:
    """A keyframe label format 1 kept in float32 seconds, which the state migration moved to microseconds."""
    return Shape(shape_id="m", shape_type="bbox", label="it", time_start=unit, time_end=unit, time_base=MICROSECONDS, source="human")


@pytest.mark.parametrize(
    ("kind", "doc", "base", "label", "units", "foreign", "migrated", "nearest"),
    [
        # A track's keyframe on frame 269,999 of a 25 fps film: 2 h 59 min 59.96 s. Its float32 seconds, migrated, are
        # 10,799,959,961 µs, a thousandth of a frame before that frame's start.
        pytest.param(
            "video",
            WORK_DOC,
            FILM,
            {"id": "k", "shape_type": "bbox", "x": 1, "y": 2, "width": 3, "height": 4, "group": "trk-1"},
            (269_999, 269_999),
            TimeBase(num=1, den=30),
            10_799_959_961,
            269_999,
            id="a-films-keyframe",
        ),
        # A region of a 48 kHz recording ending on its sample 518,399,999, the last of three hours; a migrated row 0.992
        # of a sample past sample 518,399,998's start.
        pytest.param(
            "audio",
            "Tape 3/4",
            RECORDING,
            {"id": "r", "shape_type": "segment"},
            (518_352_000, 518_399_999),
            TimeBase(num=1, den=44_100),
            10_799_999_979,
            518_399_999,
            id="a-recordings-region",
        ),
    ],
)
def test_a_label_is_kept_in_its_items_declared_base_and_one_stated_in_another_is_refused(
    state_app: Callable[..., FastAPI],
    tmp_path: Path,
    lakehouse: StandInLakehouse,
    kind: MediaKind,
    doc: str,
    base: TimeBase,
    label: dict[str, Any],
    units: tuple[int, int],
    foreign: TimeBase,
    migrated: int,
    nearest: int,
) -> None:
    times = {"time_start": units[0], "time_end": units[1]}
    unit = f"/api/annotations/{unit_path(f'{quote(doc, safe="")}/0/19')}"
    with _labeling(state_app, tmp_path / "media", kind, base, [_migrated(migrated)], doc) as client:
        stated = client.post(
            unit,
            params=WORK_QUERY,
            json={"base_version": 1, "inserts": [{**label, "label": "it", **times, "time_base_num": foreign.num, "time_base_den": foreign.den}]},
        )
        saved = client.post(unit, params=WORK_QUERY, json={"base_version": 1, "inserts": [{**label, "label": "it", **times}]})
        wire = pa.ipc.open_stream(client.get(unit, params=WORK_QUERY).content).read_all()
        published = _publish(client, lakehouse)

    assert (stated.status_code, stated.json()["type"]) == (422, "about:blank#foreign-time-base"), stated.text
    assert saved.status_code == 200, saved.text
    declared = {"time_base_num": base.num, "time_base_den": base.den}
    expected = {label["id"]: {**times, **declared}, "m": {"time_start": nearest, "time_end": nearest, **declared}}
    columns = {"time_start": pa.int64(), "time_end": pa.int64(), "time_base_num": pa.int32(), "time_base_den": pa.int32()}
    assert (wire.schema.metadata or {}).get(b"time_base") == f"{base.num}/{base.den}".encode(), "the canvas reads the item's base with its rows"
    assert _times(wire) == (columns, expected)
    assert _times(published) == (columns, expected)


def test_a_time_on_an_item_whose_dataset_declares_no_time_base_is_refused(state_app: Callable[..., FastAPI], tmp_path: Path) -> None:
    with _labeling(state_app, tmp_path / "media", "audio", None, []) as client:
        timed = client.post(
            WORK_UNIT, params=WORK_QUERY, json={"base_version": 0, "inserts": [{"id": "r", "shape_type": "segment", "time_start": 0, "time_end": 9}]}
        )
        tag = client.post(WORK_UNIT, params=WORK_QUERY, json={"base_version": 0, "inserts": [{"id": "t", "shape_type": "tag", "label": "speech"}]})
        wire = pa.ipc.open_stream(client.get(WORK_UNIT, params=WORK_QUERY).content).read_all()

    assert (timed.status_code, timed.json()["type"]) == (422, "about:blank#undeclared-time-base"), timed.text
    assert "must declare" in timed.json()["detail"]
    assert tag.status_code == 200, "a label with no time is taken on such an item"
    assert b"time_base" not in (wire.schema.metadata or {}), "the canvas is told no base, so it offers no timed label"


def test_a_label_is_timed_by_what_its_dataset_says_as_it_is_saved(state_app: Callable[..., FastAPI], tmp_path: Path) -> None:
    """A tag on the item has the annotator hold its dataset open; then a pipeline renames the column that says its rate
    and stamps the dataset anew, before anyone read the rate."""
    with _labeling(state_app, tmp_path, "audio", RECORDING, []) as client:
        client.post("/api/annotations/tags", params=WORK_QUERY, json={"adds": [{"doc_id": WORK_DOC, "keys": [0, 19], "labels": ["speech"]}]})
        documents, chunks = (lance.dataset(namespace_client=namespace_client(tmp_path), table_id=["acme", "proj1", name]) for name in ("documents", "chunks"))
        # Pylance 15.0.0 types what it takes as an iterable of these, and takes each as its own argument.
        documents.alter_columns(cast("Iterable[AlterColumn]", {"path": "rate_num", "name": "unit_num"}))
        chunks.update_schema_metadata({"lance_media.descriptor": json.dumps(_description("audio", {"num": "unit_num", "den": "rate_den"}))})
        saved = client.post(
            WORK_UNIT, params=WORK_QUERY, json={"base_version": 1, "inserts": [{"id": "r", "shape_type": "segment", "time_start": 0, "time_end": 9}]}
        )
        wire = pa.ipc.open_stream(client.get(WORK_UNIT, params=WORK_QUERY).content).read_all()

    assert saved.status_code == 200, saved.text
    assert (wire.schema.metadata or {}).get(b"time_base") == b"1/48000"
