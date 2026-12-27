"""Every item a search's words and its filters match is named to the map, by its row id, whatever table the map is drawn
from (`GET /api/atlas/matches`, `GET .../tables/{table}/matches`), and listed with no search at all (`GET /api/rows`);
what a filter may name (`GET /api/columns`, `.../values`); and the items an answer of a query names (`POST .../query/items`).
Driven through the real viewer app over HTTP on real pylance."""

from __future__ import annotations

import json
import threading
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Final

import lance
import numpy as np
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from tests.arrow_answer import meta, read_by_chunks, read_table
from tests.media_catalog import lake, lakehouse_dir, write_table
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from viewer.services import matches as viewer_matches
from viewer.services import plain_rows
from viewer.services.matches import every_match
from workbench.build_slots import BuildsBusy, BuildSlots
from workbench.lancekit.answers import CallerGone
from workbench.lancekit.introspect import dataset_info
from workbench.lancekit.read_summary import READ_SUMMARY_HEADER
from workbench.lancekit.row_filters import RowFilter


#: More rows than one block of row ids holds, the first block's matches many enough for a bitmap and the second's few.
ROWS: Final = 70_000
DATASET: Final = {"dataset": lake("wh$letters")}
MATCHES: Final = "/api/atlas/matches"
#: A map of the letters themselves, and one of their boxes, which a table of its own holds, its key a number where the
#: letters' is text.
_SPACES: Final = [
    {"name": "letters", "x": "x", "y": "y", "table": "letters", "channels": [{"name": "Topic", "column": "topic_l1"}]},
    {"name": "boxes", "x": "x", "y": "y", "table": "boxes"},
]
_DESCRIBED: Final[dict[str, Any]] = {
    "identity": {"key_fields": ["box", "no"], "doc_key": "box"},
    "display": {"body": "text"},
    "search": {"row_table": "letters", "fts": {"table": "letters", "column": "text"}, "filterable": ["year"]},
    "atlas": _SPACES,
}


def _letters(rows: int = ROWS) -> pa.Table:
    at = np.arange(rows)
    return pa.table(
        {
            "tags": pa.array([["a"]] * rows),
            "box": pa.array((at // 1000).astype(str)),
            "no": pa.array(at % 1000, pa.int32()),
            "text": ["salt from the harbour" if i % 2 else "a letter of grain" if i % 7 == 0 else "nothing" for i in at],
            "year": pa.array(1700 + at // 700, pa.int32()),
            "topic_l0": ["ropes" if i % 3 == 0 else "sails" for i in at],
            "topic_l1": ["ships"] * rows,
            "x": pa.array(at, pa.float32()),
            "y": pa.array(at, pa.float32()),
            "embedding": pa.FixedSizeListArray.from_arrays(pa.array(np.zeros(rows * 2), pa.float32()), 2),
        }
    )


@pytest.fixture(scope="module")
def viewer(tmp_path_factory: pytest.TempPathFactory) -> Iterator[TestClient]:
    root = tmp_path_factory.mktemp("catalog")
    letters = write_table(root, ["wh", "letters", "letters"], _letters(), descriptor=_DESCRIBED)
    letters.create_scalar_index("text", index_type="INVERTED", with_position=True)
    # A row that went, whose id no row takes.
    letters.delete("box = '0' AND no = 1")
    boxes = np.arange(80)
    write_table(
        root, ["wh", "letters", "boxes"], pa.table({"box": pa.array(boxes, pa.int64()), "x": pa.array(boxes, pa.float32()), "y": pa.array(boxes, pa.float32())})
    )
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(root)))) as client:
        yield client


def _filter(column: str, op: str, value: str | None = None) -> str:
    return json.dumps({"column": column, "op": op} | ({} if value is None else {"value": value}))


def _named(answer: Any) -> list[int]:
    """The row ids an answer names, read as the page reads them."""
    found: list[int] = []
    for block in read_table(answer).to_pylist():
        rows = (
            np.frombuffer(block["rows"], "<u2")
            if len(block["rows"]) < 8192
            else np.flatnonzero(np.unpackbits(np.frombuffer(block["rows"], np.uint8), bitorder="little"))
        )
        found += [block["block"] * 65_536 + int(row) for row in rows]
    return found


def _points(client: TestClient, space: str) -> dict[int, int]:
    """Which letter, or which box, each point of the map ``space`` is, by the row id its chunk sends it with."""
    _, chunks = read_by_chunks(client, "/api/atlas/points", {**DATASET, "space": space})
    return {
        row["rowid"]: int(row["doc"]) * (1000 if "key:no" in row else 1) + row.get("key:no", 0) for chunk in chunks for row in read_table(chunk).to_pylist()
    }


@pytest.mark.parametrize(
    ("asked", "matches"),
    [
        pytest.param({"filter": [_filter("year", "gte", "1702")]}, lambda i: i >= 1400, id="a-filter-most-rows-meet"),
        pytest.param({"filter": [_filter("year", "eq", "1799")]}, lambda i: i // 700 == 99, id="a-filter-few-rows-meet"),
        pytest.param({"q": "salt"}, lambda i: i % 2 == 1, id="words-tens-of-thousands-of-rows-hold"),
        pytest.param({"q": "slat", "fuzziness": 2}, lambda i: i % 2 == 1, id="words-misspelt"),
        pytest.param({"q": "letter of grain", "phrase": "true", "filter": [_filter("topic", "eq", "ropes")]}, lambda i: i % 42 == 0, id="a-phrase-and-a-topic"),
        pytest.param({"filter": [_filter("topic", "eq", "ships"), _filter("no", "lt", "2")]}, lambda i: i % 1000 < 2, id="a-topic-of-the-other-layer"),
        pytest.param({"filter": [_filter("year", "eq", "1")]}, lambda _: False, id="nothing"),
    ],
)
def test_every_match_is_named_by_the_row_id_its_point_carries(viewer: TestClient, asked: dict[str, Any], matches: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    """Put into their blocks a few batches at a time, as the matches of a table of millions are."""
    monkeypatch.setattr(viewer_matches, "GATHERED", 10_000)
    points = _points(viewer, "letters")
    answer = viewer.get(MATCHES, params={**DATASET, "space": "letters", **asked})
    found = _named(answer)

    assert [points[rowid] for rowid in found] == [i for i in range(ROWS) if matches(i) and i != 1]
    assert (meta(read_table(answer), "matched"), meta(read_table(answer), "total")) == (len(found), ROWS - 1)
    assert len(answer.content) < 20_000


def test_a_map_of_another_table_marks_each_point_an_item_of_whose_key_matches(viewer: TestClient) -> None:
    boxes = _points(viewer, "boxes")
    answer = viewer.get(MATCHES, params={**DATASET, "space": "boxes", "filter": _filter("year", "lte", "1702")})

    assert [boxes[rowid] for rowid in _named(answer)] == [0, 1, 2]
    assert meta(read_table(answer), "total") == 80


def test_a_filter_alone_lists_the_rows_the_map_marks_a_page_at_a_time(viewer: TestClient) -> None:
    wanted = {"filter": [_filter("year", "gte", "1702"), _filter("topic", "eq", "ropes")]}
    marked = len(_named(viewer.get(MATCHES, params={**DATASET, **wanted})))
    second = read_table(viewer.get("/api/rows", params={**DATASET, **wanted, "page": 2, "per_page": 10}))

    met = [i for i in range(1400, ROWS) if i % 3 == 0]
    assert [int(row["box"]) * 1000 + row["no"] for row in second.to_pylist()] == met[10:20]
    page = meta(second, "page")
    assert (page["total"], page["counted"], page["has_next"]) == (marked, True, True) == (len(met), True, True)


def test_the_list_and_the_map_of_one_filter_take_turns_in_the_pods_one_scan_slot(viewer: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    viewer.get(MATCHES, params={**DATASET, "filter": _filter("year", "gte", "1712")})
    slots, refused = viewer.app.state.resources.sort_slots, threading.Event()
    acquire = slots.acquire

    def told() -> Any:
        try:
            return acquire()
        except BuildsBusy:
            refused.set()
            raise

    monkeypatch.setattr(slots, "acquire", told)
    wanted = {**DATASET, "filter": _filter("year", "gte", "1711")}
    with ThreadPoolExecutor(2) as pool:
        with acquire():
            asked = [pool.submit(viewer.get, path, params=wanted) for path in (MATCHES, "/api/rows")]
            assert refused.wait(30)
        assert [answer.result().status_code for answer in asked] == [200, 200]


def test_a_match_is_kept_by_the_tables_versions_and_says_what_it_read(viewer: TestClient) -> None:
    asked = {**DATASET, "q": "grain", "filter": _filter("year", "gte", "1750")}
    first = viewer.get(MATCHES, params=asked)
    again = viewer.get(MATCHES, params=asked, headers={"If-None-Match": first.headers["etag"]})
    other = viewer.get(MATCHES, params=asked | {"q": "salt"}, headers={"If-None-Match": first.headers["etag"]})

    assert (again.status_code, other.status_code) == (304, 200)
    said = json.loads(first.headers[READ_SUMMARY_HEADER])
    assert "“grain” by keyword, year is at least 1750" in said["asked"]
    assert said["rows"] == meta(read_table(first), "matched") > 1


@pytest.mark.parametrize(
    ("asked", "status", "why"),
    [
        pytest.param({}, 422, "a match needs words or a filter", id="nothing-asked"),
        pytest.param({"filter": _filter("nosuch", "eq", "1")}, 422, "the table has no column 'nosuch' to filter by", id="no-such-column"),
        pytest.param(
            {"filter": _filter("topic", "contains", "rop")}, 422, "a topic is filtered by its name alone: 'eq', not 'contains'", id="a-topic-by-a-part"
        ),
        pytest.param({"filter": _filter("text", "contains", "salt")}, 400, "filtering reads 'text' whole", id="past-what-a-filter-may-read"),
    ],
)
def test_a_match_that_cannot_be_whole_is_refused_with_why(
    viewer: TestClient, asked: dict[str, Any], status: int, why: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(plain_rows, "FILTER_READ_BYTES", 1024)
    answer = viewer.get(MATCHES, params={**DATASET, **asked})

    assert (answer.status_code, answer.json()["detail"][: len(why)]) == (status, why)


def test_a_plain_tables_matches_are_all_its_search_and_filters_find(tmp_path: Path) -> None:
    """Its row ids are addresses, a fragment and a place in it, and a page of the same search ranks a thousand of them."""
    table = lance.write_dataset(_letters(6_000), str(tmp_path / "letters.lance"), max_rows_per_file=2_000)
    table.create_scalar_index("text", index_type="INVERTED")
    source = {"kind": "tables", "name": "letters", "uri": str(tmp_path / "letters.lance")}
    with TestClient(create_viewer_app(ViewerSettings.model_validate({"WORKBENCH_SOURCES": [source]}))) as client:
        answer = client.get("/api/datasets/letters~/tables/letters/matches", params={"q": "salt", "filter": _filter("no", "lt", "900")})

    met = [i for i in range(6_000) if i % 2 and i % 1000 < 900]
    assert _named(answer) == [(i // 2_000) * 2**32 + i % 2_000 for i in met]
    assert (len(met), meta(read_table(answer), "total")) == (2_700, 6_000)


def test_a_filter_is_offered_the_columns_it_can_ask_the_described_ones_first(viewer: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    offered = viewer.get("/api/columns", params=DATASET).json()
    monkeypatch.setattr(plain_rows, "FILTER_HELD_BYTES", 5 * ROWS)
    within = [column["name"] for column in viewer.get("/api/columns", params=DATASET).json()]

    assert [(column["name"], column["kind"], column["described"]) for column in offered] == [
        ("year", "integer", True),
        ("topic_l1", "text", True),
        ("box", "text", True),
        ("no", "integer", True),
        ("text", "text", True),
        ("tags", "json", False),
        ("topic_l0", "text", False),
        ("x", "float", False),
        ("y", "float", False),
        ("embedding", "vector", False),
    ]
    assert offered[0]["operators"] == ["eq", "ne", "lt", "lte", "gt", "gte", "is_null", "not_null"]
    # Of four bytes a value, and one to spare.
    assert within == ["year", "no", "x", "y"]


def test_the_values_a_filter_is_chosen_from_come_with_how_many_rows_hold_each(viewer: TestClient) -> None:
    door = f"/api/datasets/{DATASET['dataset']}/tables/letters/values"
    topics, years, vectors = (viewer.get(door, params={"column": column}) for column in ("topic_l0", "year", "embedding"))

    held = topics.json()
    assert dict(zip(held["categories"], held["counts"], strict=True)) == {"sails": 46_665, "ropes": 23_334}
    assert (years.json()["least"], years.json()["greatest"]) == (1700, 1799)
    assert vectors.status_code == 400


def _items(client: TestClient, text: str) -> Any:
    return client.post(f"/api/datasets/{DATASET['dataset']}/query/items", json={"language": "sql", "text": text})


def test_the_items_an_answer_names_are_the_points_of_their_rows_in_its_order(viewer: TestClient) -> None:
    points = _points(viewer, "letters")
    named = _items(viewer, "SELECT no, box, 'gone' AS why FROM letters WHERE no = 7 AND year < 1704 ORDER BY box DESC")
    with_one_gone = _items(viewer, "SELECT '3' AS box, 5 AS no UNION ALL SELECT '3', 5000 UNION ALL SELECT NULL, 5")
    cut_short = _items(viewer, "SELECT box, no FROM letters ORDER BY box, no")
    no_items = _items(viewer, "SELECT box, count(*) AS letters FROM letters GROUP BY box")

    assert [points[rowid] for rowid in read_table(named).column("rowid").to_pylist()] == [2007, 1007, 7]
    found = read_table(with_one_gone)
    assert ([points[rowid] for rowid in found.column("rowid").to_pylist()], meta(found, "named"), meta(found, "missing")) == ([3005], 2, 1)
    assert meta(found, "cut") is None
    assert (read_table(cut_short).num_rows, meta(read_table(cut_short), "cut")["value"]) == (10_000, "10,000")
    assert (no_items.status_code, no_items.json()["detail"]) == (422, "an answer names items by box and no, and this one has no no")


def test_a_match_nobody_waits_for_is_stopped_and_frees_its_slot(tmp_path: Path) -> None:
    table = lance.write_dataset(_letters(4_000), str(tmp_path / "letters.lance"))
    slots, stop = BuildSlots("sort or filter", 1), threading.Event()
    stop.set()

    with pytest.raises(CallerGone):
        every_match(table, dataset_info(table, "letters"), RowFilter.parse([_filter("no", "gte", "0")]), None, slots, stop)
    with slots.acquire():
        pass
