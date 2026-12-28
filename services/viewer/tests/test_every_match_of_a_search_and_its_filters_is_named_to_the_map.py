"""Every item a search's words and its filters match is named to the map, by its row id, whatever table the map is drawn
from (`GET /api/atlas/matches`, `GET .../tables/{table}/matches`), and listed with no search at all (`GET /api/rows`);
what a filter may name (`GET /api/columns`, `.../values`); and the items an answer of a query names (`POST .../query/items`).
Driven through the real viewer app over HTTP on real pylance."""

from __future__ import annotations

import json
import logging
import threading
from collections.abc import Callable, Iterator
from functools import partial
from pathlib import Path
from typing import Any, Final

import anyio
import lance
import numpy as np
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from tests.arrow_answer import meta, read_by_chunks, read_table
from tests.media_catalog import lake, lakehouse_dir, write_table
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from viewer.services import atlas_reads
from viewer.services import matches as viewer_matches
from viewer.services.matches import every_match
from workbench.build_slots import BuildSlots, CallerGone
from workbench.lancekit import scans
from workbench.lancekit.answers import Answers
from workbench.lancekit.introspect import TableAt, dataset_info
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
    # One of a table that holds none of the letters' key columns.
    {"name": "places", "x": "x", "y": "y", "table": "places"},
]
_DESCRIBED: Final[dict[str, Any]] = {
    "identity": {"key_fields": ["box", "no"], "doc_key": "box"},
    "display": {"body": "text"},
    "search": {"row_table": "letters", "fts": {"table": "letters", "column": "text"}, "filterable": ["year"]},
    "atlas": _SPACES,
    "sampling": {"embeddings": {"table": "letters", "column": "embedding", "model": "m"}},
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
            "embedding": pa.FixedSizeListArray.from_arrays(pa.array(np.ones(rows * 2), pa.float32()), 2),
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
    write_table(root, ["wh", "letters", "places"], pa.table({"place": ["harbour"], "x": pa.array([0.0], pa.float32()), "y": pa.array([0.0], pa.float32())}))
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


def test_a_map_of_another_table_marks_each_point_an_item_of_whose_key_matches(viewer: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    """The 2,100 letters found are in three boxes, each counted once against the most keys held."""
    monkeypatch.setattr(viewer_matches, "MOST_KEYS", 3)
    boxes = _points(viewer, "boxes")
    answer = viewer.get(MATCHES, params={**DATASET, "space": "boxes", "filter": _filter("year", "lte", "1702")})

    assert [boxes[rowid] for rowid in _named(answer)] == [0, 1, 2]
    assert meta(read_table(answer), "total") == 80


def test_a_map_of_a_table_that_names_no_item_is_no_map_of_the_datasets(viewer: TestClient) -> None:
    """So every map's points share a key column with the items, which a match marks them by."""
    answers = [viewer.get(door, params={**DATASET, "space": "places", "filter": _filter("year", "lte", "1702")}) for door in (MATCHES, "/api/atlas/points")]

    why = 'the atlas "places" is read from places, which has no column box (the document key)'
    assert [(answer.status_code, answer.json()["detail"]) for answer in answers] == [(404, why)] * 2


def test_a_filter_alone_lists_the_rows_the_map_marks_a_page_at_a_time(viewer: TestClient) -> None:
    wanted = {"filter": [_filter("year", "gte", "1702"), _filter("topic", "eq", "ropes")]}
    marked = len(_named(viewer.get(MATCHES, params={**DATASET, **wanted})))
    second = read_table(viewer.get("/api/rows", params={**DATASET, **wanted, "page": 2, "per_page": 10}))

    met = [i for i in range(1400, ROWS) if i % 3 == 0]
    assert [int(row["box"]) * 1000 + row["no"] for row in second.to_pylist()] == met[10:20]
    page = meta(second, "page")
    assert (page["total"], page["counted"], page["has_next"]) == (marked, True, True) == (len(met), True, True)


def test_the_list_and_the_map_of_one_filter_take_turns_in_the_pods_one_scan_slot(viewer: TestClient, after_a_scan: Callable[..., list[Any]]) -> None:
    wanted = {**DATASET, "filter": _filter("year", "gte", "1711")}

    answers = after_a_scan(viewer, *(partial(viewer.get, path, params=wanted) for path in (MATCHES, "/api/rows")))

    assert [answer.status_code for answer in answers] == [200, 200]


@pytest.mark.parametrize(
    ("path", "params"),
    [
        pytest.param("/api/neighbours", {**DATASET, "key": ["1", "2"]}, id="an-items-neighbours"),
        pytest.param("/api/atlas/distribution", {**DATASET, "space": "letters", "column": "year"}, id="a-column-over-the-map"),
        pytest.param(f"/api/datasets/{DATASET['dataset']}/tables/letters/rows", {"sort": "year"}, id="a-sorted-page"),
        pytest.param(f"/api/datasets/{DATASET['dataset']}/check", {}, id="a-check-of-the-keys"),
    ],
)
def test_a_read_that_scans_waits_its_turn_beside_another_of_the_same_page(
    viewer: TestClient, path: str, params: dict[str, Any], after_a_scan: Callable[..., list[Any]]
) -> None:
    (answer,) = after_a_scan(viewer, partial(viewer.get, path, params=params))

    assert answer.status_code == 200, answer.text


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
        pytest.param({"filter": _filter("no", "is_null", "1")}, 422, "the filter 'is_null' on column 'no' takes no value", id="a-value-it-does-not-take"),
        pytest.param({"filter": _filter("text", "contains", "salt")}, 400, "filtering reads 'text' whole", id="past-what-a-filter-may-read"),
    ],
)
def test_a_match_that_cannot_be_whole_is_refused_with_why(
    viewer: TestClient, asked: dict[str, Any], status: int, why: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(scans, "FILTER_READ_BYTES", 1024)
    answer = viewer.get(MATCHES, params={**DATASET, **asked})

    told = answer.json()
    assert (answer.status_code, told["detail"][: len(why)]) == (status, why)
    # A page lets go of the one filter that cannot be asked.
    assert told.get("filter") == (None if status == 400 or not asked else {"value": None} | json.loads(asked["filter"]))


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
    monkeypatch.setattr(scans, "FILTER_HELD_BYTES", 5 * ROWS)
    monkeypatch.setattr(viewer.app.state.resources, "answers", Answers(0))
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


def test_the_columns_a_filter_may_name_are_told_again_only_for_other_versions(tmp_path: Path) -> None:
    letters = write_table(tmp_path, ["wh", "letters", "letters"], _letters(10), descriptor=_DESCRIBED | {"atlas": _SPACES[:1]})
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(tmp_path)))) as client:
        first = client.get("/api/columns", params=DATASET)
        held = {"If-None-Match": first.headers["etag"]}
        again = client.get("/api/columns", params=DATASET, headers=held)
        letters.drop_columns(["topic_l0"])
        written = client.get("/api/columns", params=DATASET | {"at": f"letters@{TableAt.of(letters).written}"}, headers=held)

    assert (again.status_code, again.content) == (304, b"")
    assert written.status_code == 200, written.text[:300]
    names = [[column["name"] for column in answer.json()] for answer in (first, written)]
    assert ("topic_l0" in names[0], names[1]) == (True, [name for name in names[0] if name != "topic_l0"])


def test_the_values_a_filter_is_chosen_from_come_with_how_many_rows_hold_each(viewer: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    door = f"/api/datasets/{DATASET['dataset']}/tables/letters/values"
    topics, years, vectors = (viewer.get(door, params={"column": column}) for column in ("topic_l0", "year", "embedding"))

    held = topics.json()
    assert dict(zip(held["categories"], held["counts"], strict=True)) == {"sails": 46_665, "ropes": 23_334}
    assert (years.json()["least"], years.json()["greatest"]) == (1700, 1799)
    assert vectors.status_code == 400
    monkeypatch.setattr(atlas_reads, "LISTED_BYTES", 1024)
    sentences, numbers = (viewer.get(door, params={"column": column}) for column in ("text", "no"))
    assert (sentences.status_code, numbers.status_code) == (400, 200)
    assert sentences.json()["detail"].startswith("the values of 'text' are not listed: they are")


def _items(client: TestClient, text: str, answer: str | None = None) -> Any:
    return client.post(f"/api/datasets/{DATASET['dataset']}/query/items", json={"language": "sql", "text": text, "answer": answer})


def _listed(client: TestClient, text: str) -> tuple[pa.Table, dict[str, Any]]:
    """The first page of ``text``'s answer, and what it says of it."""
    shown = read_table(client.post(f"/api/datasets/{DATASET['dataset']}/query", json={"language": "sql", "text": text}))
    return shown, meta(shown, "page")


def test_the_items_named_are_those_of_the_very_rows_listed(viewer: TestClient, after_a_scan: Callable[..., list[Any]]) -> None:
    """Eight rows that every run draws anew."""
    points = _points(viewer, "letters")
    text = "SELECT box, no FROM letters ORDER BY random() LIMIT 8"
    rows, page = _listed(viewer, text)
    named = read_table(*after_a_scan(viewer, partial(_items, viewer, text, page["answer"])))
    kept_no_more = _items(viewer, text, "0" * 32 + page["answer"][32:])

    assert [points[rowid] for rowid in named.column("rowid").to_pylist()] == [int(row["box"]) * 1000 + row["no"] for row in rows.to_pylist()]
    assert (kept_no_more.status_code, kept_no_more.json()["type"]) == (409, "about:blank#query-answer-changed")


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


#: 2,100 rows of 14 KB.
_WIDE: Final = "SELECT *, repeat('wide)', 2800) AS note FROM letters WHERE no >= 970"


@pytest.mark.parametrize("ends", ["", " LIMIT 5000", " LIMIT 5000; -- the longest"])
def test_an_answer_of_wide_rows_names_every_item_of_its_rows(viewer: TestClient, ends: str) -> None:
    """2,100 rows of 14 KB are more than an answer holds, and their keys are not. A bracket in a text closes nothing."""
    points = _points(viewer, "letters")
    wide = f"{_WIDE} ORDER BY no DESC, box{ends}"
    _, page = _listed(viewer, wide)
    named = read_table(_items(viewer, wide, page["answer"]))

    assert (page["cut"]["value"], page["total"] < 2_100) == ("16 MiB", True)
    listed = [points[rowid] for rowid in named.column("rowid").to_pylist()]
    assert ([at % 1000 for at in listed], len(set(listed))) == ([no for no in range(999, 969, -1) for _ in range(70)], 2_100)
    assert (meta(named, "named"), meta(named, "cut")) == (2_100, None)


def test_a_longer_answer_names_items_only_where_the_rows_listed_are_among_them(viewer: TestClient) -> None:
    """Asked again for its keys, a statement that states no order answers the rows it did in another one, and one that draws
    them anew answers others."""
    _, unordered = _listed(viewer, _WIDE)
    drawn_anew = f"{_WIDE} ORDER BY random()"
    _, page = _listed(viewer, drawn_anew)
    refused = _items(viewer, drawn_anew, page["answer"])

    assert (unordered["ordered"], unordered["cut"], page["cut"]) == (False, page["cut"], page["cut"])
    assert meta(read_table(_items(viewer, _WIDE, unordered["answer"])), "named") == 2_100
    assert refused.status_code == 409
    assert refused.json()["type"] == "about:blank#query-answer-changed"
    assert refused.json()["detail"].startswith("The query gives other rows each time it is run")


@pytest.mark.parametrize(
    ("text", "why"),
    [
        pytest.param("SELECT box, no, no FROM letters", "Projections require unique expression names", id="a-key-column-twice-in-one-table"),
        pytest.param(
            "SELECT * FROM letters a JOIN letters b ON a.box = b.box AND a.no = b.no",
            "an answer names items by box and no, and this one has two columns named box and no: leave one out, or rename it with AS",
            id="a-key-column-of-two-tables",
        ),
        pytest.param(
            "SELECT box, no FROM letters) UNION (SELECT box, no FROM letters", "Expected: end of statement, found: ).", id="a-bracket-it-did-not-open"
        ),
        pytest.param(
            "SELECT box, no FROM letters; SELECT box, no FROM letters",
            "This feature is not implemented: The context currently only supports a single SQL statement.",
            id="two-statements",
        ),
        pytest.param("DELETE FROM letters", "DELETE is not run here", id="a-write"),
    ],
)
def test_items_are_named_only_by_a_statement_that_is_one_by_itself_and_names_each_key_once(viewer: TestClient, text: str, why: str) -> None:
    refused = _items(viewer, text)

    assert (refused.status_code, refused.json()["detail"][: len(why)]) == (422, why)


def test_a_match_nobody_waits_for_is_stopped_and_frees_its_slot(tmp_path: Path) -> None:
    table = lance.write_dataset(_letters(4_000), str(tmp_path / "letters.lance"))
    slots, stop = BuildSlots("sort or filter", 1), threading.Event()
    stop.set()

    with pytest.raises(CallerGone):
        every_match(table, dataset_info(table, "letters"), RowFilter.parse([_filter("no", "gte", "0")]), None, slots, stop)
    with slots.acquire():
        pass


def test_the_items_of_an_answer_are_looked_for_no_longer_than_their_caller_waits(
    viewer: TestClient, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    looking = threading.Event()

    def without_end(*asked: Any) -> Iterator[pa.RecordBatch]:
        """A read of a table so long that only its check ends it."""
        check = asked[-1]
        while True:
            looking.set()
            check()
            yield pa.record_batch({"box": pa.array([], pa.string()), "no": pa.array([], pa.int32()), "_rowid": pa.array([], pa.uint64())})

    monkeypatch.setattr(viewer_matches, "_matching", without_end)
    body = json.dumps({"language": "sql", "text": "SELECT box, no FROM letters WHERE no = 9"}).encode()
    path = f"/api/datasets/{DATASET['dataset']}/query/items"
    scope = {"type": "http", "method": "POST", "path": path, "query_string": b"", "headers": [(b"content-type", b"application/json")]}
    told = iter([{"type": "http.request", "body": body}])

    async def receive() -> dict[str, Any]:
        """Its body, and then that the caller left, once its items are looked for."""
        if (said := next(told, None)) is not None:
            return said
        if not looking.is_set():
            await anyio.sleep_forever()
        return {"type": "http.disconnect"}

    async def send(_message: Any) -> None: ...

    assert viewer.portal is not None
    with caplog.at_level(logging.INFO, "workbench.audit"):
        viewer.portal.call(viewer.app, scope, receive, send)

    ended = [vars(record)["audit.ended"] for record in caplog.records if vars(record).get("audit.action") == "dataset.query"]
    assert ended == ["cancelled"]
