"""How a column's values are spread over a map's whole table and over the points selected on it (`GET` and `POST
/api/atlas/distribution`, `docs/design/data-path.md` §8.10), over HTTP on real pylance: the selection is counted in the
steps of the whole, at the versions the page reads; the whole is kept by version and the selection is not; a column the
description does not show is refused in the same words as one that is not there; a read takes the pod's scan slot and ends
once nobody waits; and what is kept answers nobody the catalog refuses. What a distribution holds and its bounds are
`packages/lance-atlas/tests`'."""

from __future__ import annotations

import json
import threading
from typing import TYPE_CHECKING, Any, cast

import lance
import pyarrow as pa
import pytest
from fastapi import Request
from fastapi.testclient import TestClient
from lance.dataset import LanceStats

from lance_atlas import SELECTED_ROWS, distribution
from tests.arrow_answer import meta, read_by_chunks, read_table
from tests.media_catalog import lakehouse_dir, lakehouse_rest, write_table
from tests.vending_catalog import VendingCatalog
from viewer.api import security
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from viewer.services.atlas_reads import SummarisedReads
from workbench import build_slots
from workbench.build_slots import BuildSlots
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit import scans
from workbench.lancekit.read_summary import READ_SUMMARY_HEADER


if TYPE_CHECKING:
    from collections.abc import Callable, Iterator
    from pathlib import Path

    from httpx import Response

DOOR = "/api/atlas/distribution"
_DATASET = {"dataset": "lake~wh$films"}
_DESCRIPTOR: dict[str, Any] = {
    "identity": {"key_fields": ["film", "scene"]},
    "search": {"row_table": "chunks"},
    "display": {"body": "text", "title": ["film"], "metadata": [{"field": "minutes", "label": "Minutes"}]},
    "atlas": [{"name": "text", "x": "x", "y": "y", "table": "chunks", "channels": [{"name": "genre", "column": "genre"}]}],
}


def _scenes(rows: int = 64) -> pa.Table:
    at = range(rows)
    return pa.table(
        {
            "film": [f"f{i // 4}" for i in at],
            "scene": pa.array([i % 4 for i in at], pa.int32()),
            "text": [f"scene {i}" for i in at],
            "genre": ["crime" if i % 4 else "comedy" for i in at],
            "minutes": pa.array(at, pa.int32()),
            "salary": pa.array(at, pa.int32()),
            "x": pa.array([float(i) for i in at], pa.float32()),
            "y": pa.array([float(i) for i in at], pa.float32()),
        }
    )


def _write(root: Path, descriptor: dict[str, Any] = _DESCRIPTOR) -> str:
    return write_table(root, ["wh", "films", "chunks"], _scenes(), descriptor=descriptor).uri


@pytest.fixture
def location(tmp_path: Path) -> str:
    return _write(tmp_path)


@pytest.fixture
def viewer(tmp_path: Path, location: str) -> Iterator[TestClient]:
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(str(tmp_path))))) as client:
        yield client


def _whole(client: TestClient, column: str, **more: Any) -> Response:
    return client.get(DOOR, params={**_DATASET, "column": column, **more})


def _selected(client: TestClient, whole: Response | dict[str, Any], rowids: list[int], **more: Any) -> Response:
    """``rowids`` counted like ``whole``, as the page hands back the answer it draws them beside."""
    like = whole if isinstance(whole, dict) else whole.json()
    return client.post(DOOR, params={**_DATASET, "column": like["column"], **more}, json={"rowids": rowids, "like": like})


def _summary(answer: Response) -> dict[str, Any]:
    return json.loads(answer.headers[READ_SUMMARY_HEADER])


def test_a_selection_is_counted_in_the_steps_of_the_whole_which_alone_is_kept(viewer: TestClient) -> None:
    _, chunks = read_by_chunks(viewer, "/api/atlas/points", _DATASET)
    points = [row for chunk in chunks for row in read_table(chunk).to_pylist()]
    chosen = [row["rowid"] for row in points if row["doc"] == "f1"]

    first = _whole(viewer, "minutes")
    again = _whole(viewer, "minutes")
    unchanged = viewer.get(DOOR, params={**_DATASET, "column": "minutes"}, headers={"If-None-Match": first.headers["etag"]})
    selections = [_selected(viewer, first, chosen) for _ in range(2)]
    genres = _whole(viewer, "genre")
    genre = _selected(viewer, genres, chosen).json()

    assert first.json() == {
        "column": "minutes",
        "kind": "number",
        "whole": True,
        "edges": [2.0 * i for i in range(33)],
        "least": 0.0,
        "greatest": 63.0,
        "categories": [],
        "counts": [2] * 32,
        "others": 0,
        "missing": 0,
        "read": 64,
        "rows": 64,
        "gone": 0,
        "cut": [],
    }
    assert (again.content, "kept" in _summary(first), "kept" in _summary(again), unchanged.status_code) == (first.content, False, True, 304)
    for selection in selections:
        assert selection.json() == {**first.json(), "least": 4.0, "greatest": 7.0, "counts": [0, 0, 2, 2, *[0] * 28], "read": 4, "rows": 4}
        assert (selection.headers["cache-control"], selection.headers.get("etag"), "kept" in _summary(selection)) == ("no-store", None, False)
    assert (genres.json()["categories"], genres.json()["counts"], genre["counts"]) == (["crime", "comedy"], [48, 16], [3, 1])


def test_a_count_is_made_at_the_versions_its_page_reads_and_a_point_gone_since_is_told(viewer: TestClient, location: str) -> None:
    opened = viewer.get("/api/datasets/lake~wh$films").json()["tables"]["chunks"]
    at = f"chunks@{opened['version']}@{opened['committed_at']}"
    before = _whole(viewer, "minutes")
    lance.dataset(location).delete("minutes >= 60")

    latest, pinned = _whole(viewer, "minutes"), _whole(viewer, "minutes", at=at)
    now, then = (_selected(viewer, before, [0, 63], **more).json() for more in ({}, {"at": at}))

    assert (latest.json()["read"], pinned.content, pinned.headers["etag"]) == (60, before.content, before.headers["etag"])
    assert latest.headers["etag"] != before.headers["etag"]
    assert [(one["read"], one["gone"], one["rows"]) for one in (now, then)] == [(1, 1, 2), (2, 0, 2)]


def test_a_column_the_description_does_not_show_is_refused_as_one_that_is_not_there(viewer: TestClient) -> None:
    hidden, absent = (_whole(viewer, column) for column in ("salary", "wages"))
    picked = _selected(viewer, {**_whole(viewer, "minutes").json(), "column": "salary"}, [0])
    shown = [_whole(viewer, column).status_code for column in ("film", "scene", "text", "genre", "minutes", "x", "y")]

    assert [one.status_code for one in (hidden, absent, picked)] == [400, 400, 400]
    assert hidden.json()["detail"].replace("salary", "wages") == absent.json()["detail"]
    assert shown == [200] * 7


def test_a_selection_past_what_is_read_of_one_is_sent_as_some_of_its_points_and_how_many_there_are(viewer: TestClient) -> None:
    whole = _whole(viewer, "minutes")
    some = viewer.post(DOOR, params={**_DATASET, "column": "minutes"}, json={"rowids": [0, 32, 63], "of": 300_000, "like": whole.json()})
    all_sent = _selected(viewer, whole, list(range(SELECTED_ROWS + 1)))
    fewer = viewer.post(DOOR, params={**_DATASET, "column": "minutes"}, json={"rowids": [0, 1], "of": 1, "like": whole.json()})

    found = some.json()
    assert (found["read"], found["gone"], found["rows"], found["cut"]) == (3, 0, 300_000, ["rows"])
    assert _summary(some)["cut"] == [{"bound": "rows one selection reads", "value": f"{SELECTED_ROWS:,}"}]
    assert (all_sent.status_code, fewer.status_code) == (422, 400)


def test_a_selection_that_names_no_rows_or_no_steps_of_the_column_is_refused(viewer: TestClient) -> None:
    whole = _whole(viewer, "minutes").json()

    assert [_selected(viewer, whole, rowids).status_code for rowids in cast("list[Any]", [[-1], [2**64], [1.5]])] == [422] * 3
    assert _selected(viewer, {**whole, "edges": [2.0, 1.0]}, [0]).status_code == 422
    other = viewer.post(DOOR, params={**_DATASET, "column": "genre"}, json={"rowids": [0], "like": whole})
    assert (other.status_code, "counted like another of it" in other.json()["detail"]) == (400, True)


def test_a_whole_its_time_bound_cut_says_so_and_is_not_kept(viewer: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(distribution, "STEP_ROWS", 8)
    monkeypatch.setattr(distribution, "READ_SECONDS", 0.0)
    cut = _whole(viewer, "minutes")
    monkeypatch.undo()
    selected = _selected(viewer, cut, [0, 40])
    whole = _whole(viewer, "minutes")

    # The steps are those of the part the page draws, though the whole's are others by now.
    assert (selected.json()["edges"], selected.json()["counts"], selected.json()["others"]) == (cut.json()["edges"], [1, *[0] * 7], 1)
    assert (cut.json()["cut"], cut.json()["read"], cut.headers.get("etag"), cut.headers["cache-control"]) == (["seconds"], 8, None, "no-store")
    assert _summary(cut)["cut"] == [{"bound": "seconds a distribution reads", "value": "5"}]
    assert (whole.json()["cut"], whole.json()["read"]) == ([], 64)


def test_what_the_texts_of_a_table_take_on_disk_is_asked_of_its_files_once(viewer: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    """It is a request a file on an object store, so the viewer keeps it for the version, whichever column is counted."""
    asked: list[str] = []
    data_stats = LanceStats.data_stats

    def told(stats: LanceStats) -> Any:
        asked.append("files")
        return data_stats(stats)

    monkeypatch.setattr(LanceStats, "data_stats", told)

    assert [_whole(viewer, column).status_code for column in ("text", "film", "genre")] == [200] * 3
    assert asked == ["files"]


def test_a_count_takes_the_pods_scan_slot_in_its_turn_or_is_refused_with_when_to_ask_again(
    viewer: TestClient, monkeypatch: pytest.MonkeyPatch, after_a_scan: Callable[..., list[Any]]
) -> None:
    kept = _whole(viewer, "minutes")
    (waited,) = after_a_scan(viewer, lambda: _selected(viewer, kept, [0]))
    monkeypatch.setattr(build_slots, "TURN_SECONDS", 0.0)
    slots = viewer.app.state.resources.sort_slots = BuildSlots("sort or filter", scans.SCAN_SLOTS)

    with slots.acquire():
        busy = [_whole(viewer, "genre"), _selected(viewer, kept, [0])]
        served = _whole(viewer, "minutes")

    assert [(one.status_code, one.headers["Retry-After"]) for one in busy] == [(503, "5")] * 2
    assert served.content == kept.content
    assert waited.status_code == 200


def test_a_count_nobody_waits_for_ends_at_its_next_step(viewer: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    left, ended = threading.Event(), threading.Event()
    read_with: list[object] = []
    read = SummarisedReads.scan

    def scan(self: SummarisedReads, source: Any, **options: Any) -> pa.Table:
        read_with.append(options)
        assert left.wait(30)
        return read(self, source, **options)

    async def gone(_request: Request) -> bool:
        return True

    monkeypatch.setattr(distribution, "STEP_ROWS", 8)
    monkeypatch.setattr(SummarisedReads, "scan", scan)
    monkeypatch.setattr(Request, "is_disconnected", gone)
    monkeypatch.setattr(scans, "release_memory", ended.set)

    answer = _whole(viewer, "minutes")
    left.set()

    assert answer.status_code == 503
    assert ended.wait(30)
    assert len(read_with) == 1


def test_a_kept_count_answers_nobody_the_catalog_refuses(tmp_path: Path) -> None:
    catalog = VendingCatalog(_write(tmp_path), {"caller-a": {}, "caller-b": "refuse"})
    app = create_viewer_app(ViewerSettings.model_validate({**lakehouse_rest(catalog.url)}))
    as_whom = {"token": "caller-a"}
    app.dependency_overrides[security._deps.lakehouse_caller] = lambda: LakehouseCaller(subject=f"keycloak~{as_whom['token']}", token=lambda: as_whom["token"])
    try:
        with TestClient(app) as client:
            kept = _whole(client, "minutes")
            as_whom["token"] = "caller-b"
            refused = [_whole(client, "minutes"), _selected(client, kept, [0])]
    finally:
        catalog.close()

    assert kept.status_code == 200, kept.text
    assert [one.status_code for one in refused] == [403, 403]


def test_a_key_and_a_channel_are_sent_whatever_they_are_called(tmp_path: Path) -> None:
    """Under names of their own, so a key called ``offset`` or a channel called ``doc`` is no other column; of two channels
    of one name the first, and of a filter named twice, which colours a map that names no channel, one."""
    fields = {"film": "film", "scene": "offset", "text": "rowid"}
    table = _scenes().rename_columns([fields.get(name, name) for name in _scenes().column_names])
    channels = [{"name": "doc", "column": "genre"}, {"name": "offset", "column": "genre"}, {"name": "doc", "column": "film"}]
    descriptor = {
        **_DESCRIPTOR,
        "identity": {"key_fields": ["film", "offset", "rowid"]},
        "display": {"body": "genre"},
        "search": {"row_table": "chunks", "filterable": ["genre", "genre"]},
        "atlas": [{**_DESCRIPTOR["atlas"][0], "channels": channels}, {**_DESCRIPTOR["atlas"][0], "name": "filters", "channels": []}],
    }
    write_table(tmp_path, ["wh", "films", "chunks"], table, descriptor=descriptor)
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(str(tmp_path))))) as client:
        manifest, [chunk] = read_by_chunks(client, "/api/atlas/points", _DATASET)
        _, [filtered] = read_by_chunks(client, "/api/atlas/points", {**_DATASET, "space": "filters"})
        sample = client.get("/api/atlas/sample", params={**_DATASET, "version": meta(manifest, "version")})

    named = ["x", "y", "key:offset", "key:rowid", "rowid", "doc", "channel:doc", "channel:offset"]
    points = read_table(sample)
    assert (read_table(chunk).column_names, points.column_names) == (named, [*named, "fragment", "offset"])
    assert read_table(filtered).column_names == [*named[:-2], "channel:genre"]
    assert points.to_pylist()[5] == {
        "x": 5.0,
        "y": 5.0,
        "key:offset": 1,
        "key:rowid": "scene 5",
        "rowid": 5,
        "doc": "f1",
        "channel:doc": "crime",
        "channel:offset": "crime",
        "fragment": 0,
        "offset": 5,
    }
