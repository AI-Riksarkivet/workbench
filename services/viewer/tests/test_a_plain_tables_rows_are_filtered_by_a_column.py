"""A table nobody stamped is narrowed by its columns' values: typed filters, judged before they run.

Driven through the real viewer app over HTTP on real Lance tables: each operator on each kind of column that offers it,
with nulls and NaN where they decide the answer; what a column cannot take refused by name; filters together with a page,
a sort, a text search and a ranking; and the bounds a filter is judged by, which an index on its column lifts.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import decimal
import json
import threading
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Literal, cast

import lance
import pyarrow as pa
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from tests.arrow_answer import meta, read_table
from tests.stalled_storage import stalled
from viewer.core.config import ViewerSettings, get_viewer_settings
from viewer.main import create_viewer_app
from viewer.services import plain_rows
from workbench import build_slots
from workbench.build_slots import BuildSlots, CallerGone
from workbench.lancekit import scans
from workbench.lancekit.introspect import dataset_info
from workbench.lancekit.timed_reads import SILENT_STORE, TimedReads


ROWS = "/api/datasets/survey~/tables/survey/rows"


def _survey() -> pa.Table:
    """Four rows, the last holding nothing but its key; row 2's reading is NaN."""
    return pa.table(
        {
            "key": pa.array([0, 1, 2, 3], pa.int64()),
            "note": pa.array(["salt in the harbour", "Å 'iron' 50%", "salt and grain", None]),
            "kind": pa.array(["cargo", "post", "cargo", None]).dictionary_encode(),
            "count": pa.array([3, 200, 4, None], pa.uint8()),
            "reading": pa.array([0.1, -2.5, float("nan"), None], pa.float32()),
            "price": pa.array([decimal.Decimal("1.10"), decimal.Decimal("-2.00"), decimal.Decimal("7.25"), None], pa.decimal128(10, 2)),
            "open": pa.array([True, False, True, None]),
            "day": pa.array([dt.date(1701, 5, 1), dt.date(1702, 1, 1), dt.date(1702, 6, 1), None]),
            "seen": pa.array([1704164645123456, 0, 1, None], pa.timestamp("us", "Europe/Stockholm")),
            "at": pa.array([3723004000, 18000000000, 18000100000, None], pa.time64("us")),
            "place": pa.FixedSizeListArray.from_arrays(pa.array([1, 0, 0.9, 0.1, 0, 1, 0, 0], pa.float32()), 2, mask=pa.array([False, False, False, True])),
            "tags": pa.array([["a"], [], ["b"], None], pa.list_(pa.utf8())),
            "scan": lance.blob_array([b"one", b"two", b"three", None]),
            "exact": pa.array([decimal.Decimal("1.10"), decimal.Decimal("-2.25"), decimal.Decimal(10) ** 45, None], pa.decimal256(50, 2)),
            "hundreds": pa.array([decimal.Decimal(1200), decimal.Decimal(-300), decimal.Decimal(0), None], pa.decimal128(10, -2)),
            "level": pa.array([10, 20, 10, None], pa.int64()).dictionary_encode(),
            "run": pa.array([uuid.UUID(int=1).bytes, uuid.UUID(int=2).bytes, uuid.UUID(int=3).bytes, None], pa.uuid()),
            "kept": pa.ExtensionArray.from_storage(pa.bool8(), pa.array([1, 0, 1, None], pa.int8())),
            "extra": pa.array(['{"by": "Ada"}', '{"by": "Ida"}', "null", None], pa.json_()),
            "ages": pa.array([[3, 4], [], [5], None], pa.list_(pa.int16())),
            "took": pa.array([1_500_000, -1, 90_000_000, None], pa.duration("us")),
        },
    )


@pytest.fixture
def client(tmp_path: Path) -> Iterator[TestClient]:
    lance.write_dataset(_survey(), str(tmp_path / "survey.lance"), data_storage_version="2.2")
    settings = ViewerSettings.model_validate({"WORKBENCH_SOURCES": [{"kind": "tables", "name": "survey", "uri": str(tmp_path / "survey.lance")}]})
    app = create_viewer_app(settings)
    app.dependency_overrides[get_viewer_settings] = lambda: settings
    with TestClient(app) as test_client:
        yield test_client


def _filters(*asked: tuple[str, ...]) -> list[str]:
    return [json.dumps(dict(zip(("column", "op", "value"), one, strict=False))) for one in asked]


@pytest.mark.parametrize(
    ("asked", "keys"),
    [
        pytest.param(("note", "contains", "salt"), [0, 2], id="text-contains"),
        pytest.param(("note", "eq", "Å 'iron' 50%"), [1], id="text-is-a-quoted-value"),
        pytest.param(("note", "eq", "' OR 1=1 --"), [], id="text-is-never-sql"),
        pytest.param(("note", "ne", "salt and grain"), [0, 1, 3], id="text-is-not-keeps-the-null"),
        pytest.param(("note", "is_null"), [3], id="text-is-null"),
        pytest.param(("note", "not_null"), [0, 1, 2], id="text-is-not-null"),
        pytest.param(("kind", "eq", "cargo"), [0, 2], id="a-dictionary-of-names"),
        pytest.param(("count", "eq", "200"), [1], id="number-is"),
        pytest.param(("count", "gte", "4"), [1, 2], id="number-from"),
        pytest.param(("count", "lt", "4"), [0], id="number-under"),
        pytest.param(("count", "is_null"), [3], id="number-is-null"),
        pytest.param(("reading", "gt", "0.05"), [0], id="float-above-leaves-nan-out"),
        pytest.param(("reading", "eq", "0.1"), [0], id="float-is-as-shown"),
        pytest.param(("price", "eq", "1.1"), [0], id="decimal-is"),
        pytest.param(("price", "lte", "0"), [1], id="decimal-to"),
        pytest.param(("open", "is_true"), [0, 2], id="boolean-true"),
        pytest.param(("open", "is_false"), [1], id="boolean-false"),
        pytest.param(("day", "gte", "1702-01-01"), [1, 2], id="date-from"),
        pytest.param(("seen", "eq", "2024-01-02T03:04:05.123456Z"), [0], id="time-stamp-is-as-shown"),
        pytest.param(("seen", "lte", "1970-01-01"), [1], id="time-stamp-to-a-day-in-utc"),
        pytest.param(("at", "eq", "05:00:00.1"), [2], id="time-of-day-is"),
        pytest.param(("at", "lte", "05:00"), [0, 1], id="time-of-day-to"),
        pytest.param(("place", "is_null"), [3], id="vector-is-null"),
        pytest.param(("scan", "not_null"), [0, 1, 2], id="blob-is-not-null"),
        pytest.param(("exact", "eq", "1.1"), [0], id="decimal-of-256-bits-is"),
        pytest.param(("exact", "gt", "9999999999999999999999999999999999999999"), [2], id="decimal-of-256-bits-above-what-128-hold"),
        pytest.param(("exact", "ne", "-2.25"), [0, 2, 3], id="decimal-of-256-bits-is-not"),
        pytest.param(("hundreds", "eq", "1200"), [0], id="decimal-of-hundreds-is"),
        pytest.param(("hundreds", "lte", "0"), [1, 2], id="decimal-of-hundreds-to"),
        pytest.param(("level", "eq", "10"), [0, 2], id="a-dictionary-of-numbers-is"),
        pytest.param(("level", "gt", "10"), [1], id="a-dictionary-of-numbers-above"),
        pytest.param(("run", "eq", "00000000-0000-0000-0000-000000000002"), [1], id="uuid-is"),
        pytest.param(("run", "ne", "00000000-0000-0000-0000-000000000002"), [0, 2, 3], id="uuid-is-not"),
        pytest.param(("kept", "is_true"), [0, 2], id="boolean-in-a-byte-true"),
        pytest.param(("kept", "is_false"), [1], id="boolean-in-a-byte-false"),
        pytest.param(("extra", "contains", "Ada"), [0], id="json-contains"),
        pytest.param(("extra", "is_null"), [3], id="json-is-null-where-there-is-none-and-not-where-it-says-null"),
        pytest.param(("tags", "contains", "a"), [0], id="a-list-of-texts-holds"),
        pytest.param(("ages", "contains", "5"), [2], id="a-list-of-numbers-holds"),
        pytest.param(("took", "eq", "1.5"), [0], id="duration-is-its-seconds"),
        pytest.param(("took", "lt", "0"), [1], id="duration-under"),
    ],
)
def test_a_filter_admits_the_rows_whose_value_meets_it(client: TestClient, asked: tuple[str, ...], keys: list[int]) -> None:
    answer = read_table(client.get(ROWS, params={"filter": _filters(asked)}))

    assert answer.column("key").to_pylist() == keys
    assert (meta(answer, "page")["total"], meta(answer, "page")["counted"]) == (len(keys), True)


@pytest.mark.parametrize(
    ("asked", "detail"),
    [
        pytest.param(("gone", "eq", "1"), "the table has no column 'gone' to filter by", id="no-such-column"),
        pytest.param(("count", "eq", "300"), "column 'count' holds whole numbers from 0 to 255, and '300' is not one", id="past-the-type"),
        pytest.param(
            ("price", "eq", "1.105"),
            "column 'price' holds numbers of at most 10 digits, 2 of them after the point, and '1.105' is not one",
            id="finer-than-the-type",
        ),
        pytest.param(("reading", "gt", "nan"), "column 'reading' holds numbers, and 'nan' is not one", id="not-a-number"),
        pytest.param(("reading", "gt", "1e39"), "column 'reading' holds numbers up to 3.40282e+38, and '1e39' is not one", id="past-a-float"),
        pytest.param(
            ("seen", "gt", "noon"), "column 'seen' holds moments such as 2024-01-31T14:25:30, to the microsecond, and 'noon' is not one", id="not-a-moment"
        ),
        pytest.param(("reading", "gt", "1_0"), "column 'reading' holds numbers, and '1_0' is not one", id="digits-apart"),
        pytest.param(("count", "eq", "0x10"), "column 'count' holds whole numbers, and '0x10' is not one", id="hexadecimal"),
        pytest.param(("took", "eq", "1_0"), "column 'took' holds seconds, to the microsecond, and '1_0' is not one", id="digits-apart-of-a-duration"),
        pytest.param(("price", "eq", "1_0"), "and '1_0' is not one", id="digits-apart-of-a-decimal"),
        pytest.param(("day", "gt", "May"), "column 'day' holds dates such as 2024-01-31, and 'May' is not one", id="not-a-date"),
        pytest.param(("at", "gt", "25:00"), "column 'at' holds times of day such as 14:25:30, to the microsecond, and '25:00' is not one", id="not-a-time"),
        pytest.param(("count", "contains", "3"), "the filter 'contains' does not apply to", id="an-operator-of-another-kind"),
        pytest.param(("tags", "is_null"), "does not apply to: it takes contains", id="a-list-is-null"),
        pytest.param(("ages", "contains", "x"), "column 'ages' holds whole numbers, and 'x' is not one", id="not-an-item-of-the-list"),
        pytest.param(
            ("exact", "eq", "1.105"),
            "column 'exact' holds numbers of at most 50 digits, 2 of them after the point, and '1.105' is not one",
            id="finer-than-256-bits-hold",
        ),
        pytest.param(("hundreds", "eq", "1250"), "column 'hundreds' holds multiples of 100, and '1250' is not one", id="finer-than-hundreds"),
        pytest.param(("run", "eq", "salt"), "column 'run' holds UUIDs, and 'salt' is not one", id="not-a-uuid"),
        pytest.param(("took", "eq", "0.0000001"), "column 'took' holds seconds, to the microsecond, and '0.0000001' is not one", id="finer-than-a-duration"),
        pytest.param(("extra", "eq", "null"), "the filter 'eq' does not apply to: it takes contains", id="json-is"),
        pytest.param(("count", "gt"), "the filter 'gt' on column 'count' needs a value", id="no-value"),
        pytest.param(("count", "like", "3"), "a filter could not be read: op: Input should be 'eq'", id="no-such-operator"),
        pytest.param(("count", "is_null", "3"), "the filter 'is_null' on column 'count' takes no value", id="a-value-too-many"),
    ],
)
def test_a_filter_its_column_cannot_take_is_refused_by_name(client: TestClient, asked: tuple[str, ...], detail: str) -> None:
    refused = client.get(ROWS, params={"filter": _filters(asked)})

    assert refused.status_code == 422
    assert detail in refused.json()["detail"]


def test_each_column_says_which_filters_it_takes(client: TestClient) -> None:
    columns = meta(read_table(client.get(ROWS)), "page")["columns"]

    nulls = ["is_null", "not_null"]
    ordered = ["eq", "ne", "lt", "lte", "gt", "gte", *nulls]
    assert {c["name"]: c["operators"] for c in columns} == {
        "key": ordered,
        "note": ["contains", "eq", "ne", *nulls],
        "kind": ["contains", "eq", "ne", *nulls],
        "count": ordered,
        "reading": ordered,
        "price": ordered,
        "open": ["is_true", "is_false", *nulls],
        "day": ordered,
        "seen": ordered,
        "at": ordered,
        "place": nulls,
        "tags": ["contains"],
        "scan": nulls,
        "exact": ordered,
        "hundreds": ordered,
        "level": ordered,
        "run": ["eq", "ne", *nulls],
        "kept": ["is_true", "is_false", *nulls],
        "extra": ["contains", *nulls],
        "ages": ["contains"],
        "took": ordered,
    }


def test_filters_narrow_a_sorted_page_together_and_count_what_they_admit(client: TestClient) -> None:
    # The highest price is the one filtered out: sorted before they are narrowed, it would lead the page.
    filters = _filters(("key", "ne", "2"), ("price", "not_null"))
    answer = read_table(client.get(ROWS, params={"filter": filters, "sort": "price", "order": "desc", "limit": 2}))

    assert (answer.column("key").to_pylist(), meta(answer, "page")["total"]) == ([0, 1], 2)


def test_filters_narrow_a_text_search_and_a_ranking_before_they_rank(client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # One hit ranked, and one neighbour: narrowed after they were ranked, neither would be left.
    monkeypatch.setattr(plain_rows, "MAX_HITS", 1)
    monkeypatch.setattr(plain_rows, "SIMILAR_RANKED", 0)
    ds = lance.dataset(str(tmp_path / "survey.lance"))
    ds.create_scalar_index("note", "INVERTED")
    ds.create_index("place", "IVF_FLAT", num_partitions=1, metric="l2")

    hits = read_table(client.get(ROWS, params={"q": "salt", "filter": _filters(("key", "lt", "2"))}))
    nearest = read_table(client.get(ROWS, params={"near": 0, "limit": 1, "filter": _filters(("key", "gt", "1"))}))

    assert (hits.column("key").to_pylist(), "_score" in hits.column_names) == ([0], True)
    assert (nearest.column("key").to_pylist(), "_distance" in nearest.column_names) == ([2], True)


def test_a_filter_too_wide_to_count_stops_at_its_page_and_says_that_more_rows_follow(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(plain_rows, "FILTER_COUNT_BYTES", 0)
    filters = _filters(("key", "gte", "1"))
    first, last = (meta(read_table(client.get(ROWS, params={"filter": filters, "limit": 2, "offset": offset})), "page") for offset in (0, 2))

    assert (first["total"], first["counted"]) == (3, False)
    assert (last["total"], last["counted"]) == (3, True)


@pytest.mark.parametrize(
    ("bound", "detail"),
    [
        pytest.param("FILTER_READ_BYTES", "filtering reads {column!r} whole, {figure:,} bytes on disk, past the 1 byte a filter may read", id="read"),
        pytest.param("FILTER_HELD_BYTES", "bytes of {column!r} at once, past the 1 byte a filter may hold", id="held"),
    ],
)
@pytest.mark.parametrize(
    ("asked", "index", "keys"),
    [
        pytest.param(("note", "eq", "salt and grain"), "BTREE", [2], id="text"),
        # A list's bytes on disk are its items', which Lance counts under a field of their own.
        pytest.param(("tags", "contains", "a"), "LABEL_LIST", [0], id="list"),
    ],
)
def test_a_filter_past_a_bound_is_refused_naming_it_unless_an_index_answers_it(
    client: TestClient,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    asked: tuple[str, ...],
    index: Literal["BTREE", "LABEL_LIST"],
    keys: list[int],
    bound: str,
    detail: str,
) -> None:
    ds = lance.dataset(str(tmp_path / "survey.lance"))
    monkeypatch.setattr(scans, bound, 1)

    refused = client.get(ROWS, params={"filter": _filters(asked)})
    ds.create_scalar_index(asked[0], index)
    answered = client.get(ROWS, params={"filter": _filters(asked)})
    substring = client.get(ROWS, params={"filter": _filters(("note", "contains", "salt"))})

    figure = plain_rows.bytes_on_disk(ds)[asked[0]]
    assert (refused.status_code, figure > 1) == (400, True)
    assert detail.format(column=asked[0], figure=figure) in refused.json()["detail"]
    assert read_table(answered).column("key").to_pylist() == keys
    assert substring.status_code == 400


@pytest.mark.parametrize(
    ("asked", "told"),
    [
        pytest.param(
            {"filter": _filters(("key", "gte", "1"))},
            "filtering took longer than 0.05 s and was given up; filter by a column with an index",
            id="a filter",
        ),
        pytest.param(
            {"sort": "key"},
            "sorting took longer than 0.05 s and was given up; search or page it unsorted instead",
            id="a sort",
        ),
    ],
)
def test_a_read_that_scans_past_its_time_is_refused_and_keeps_its_slot_until_it_ends(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, asked: dict[str, str], told: str
) -> None:
    released, ended = threading.Event(), threading.Event()

    def held_open() -> None:
        assert released.wait(30)
        ended.set()

    # Such a read holds its slot until its memory is given back: held there, it runs past its time.
    monkeypatch.setattr(scans, "release_memory", held_open)
    monkeypatch.setattr(scans, "FILTER_SECONDS", 0.05)
    late = client.get(ROWS, params=asked)
    busy = client.get(ROWS, params={"filter": _filters(("key", "gte", "2"))})
    released.set()

    assert late.status_code == 503
    assert late.json()["detail"] == told
    assert (busy.status_code, busy.headers.get("retry-after")) == (503, "5")
    assert ended.wait(30)


def test_a_filtered_read_nobody_waits_for_stops_and_gives_its_slot_back(tmp_path: Path) -> None:
    ds = lance.write_dataset(_survey(), str(tmp_path / "survey.lance"), data_storage_version="2.2")
    slots, stop = BuildSlots("sort or filter", 1), threading.Event()
    asked = plain_rows.RowsQuery.model_validate({"filters": [{"column": "key", "op": "gte", "value": "1"}]})
    stop.set()

    with pytest.raises(CallerGone):
        plain_rows.read_page(ds, dataset_info(ds, "survey"), "survey~survey", asked, slots, stop)

    slots.acquire().release()


@pytest.mark.parametrize("opens", [pytest.param(True, id="opening"), pytest.param(False, id="reading")])
@pytest.mark.parametrize(
    ("asked", "doing"),
    [
        pytest.param({"q": "salt"}, "this search", id="a text search"),
        pytest.param({"near": 0}, "finding similar rows", id="similar rows"),
    ],
)
def test_a_search_of_storage_that_stopped_answering_is_given_up_and_holds_its_slot_until_it_answers(
    client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, asked: dict[str, str | int], doing: str, opens: bool
) -> None:
    ds = lance.dataset(str(tmp_path / "survey.lance"))
    ds.create_scalar_index("note", "INVERTED")
    ds.create_index("place", "IVF_FLAT", num_partitions=1)
    monkeypatch.setattr(build_slots, "TURN_SECONDS", 0.1)
    searches = cast("FastAPI", client.app).state.resources.searches = TimedReads(1)
    with searches.slots.acquire():
        busy = client.get(ROWS, params=asked)

    async def freed() -> None:
        searches.slots.acquire().release()

    async def still_here() -> bool:
        return False

    with stalled(monkeypatch, opens=opens):
        late, next_one = client.get(ROWS, params=asked), client.get(ROWS, params=asked)
        other = client.get("/api/datasets")
    # The first read gives its slot back once the storage answers it.
    monkeypatch.setattr(build_slots, "TURN_SECONDS", 30)
    asyncio.run(build_slots.in_turn(freed, still_here))
    after = client.get(ROWS, params=asked)

    assert (late.status_code, late.json()["detail"]) == (503, f"{doing} took longer than 0.2 s and was given up; its storage may be slow to answer: try again")
    # Told at once that nothing answers, and no time to ask again; only a slot held by a read that may still answer has a line.
    assert (next_one.status_code, next_one.json()["detail"], next_one.headers.get("retry-after")) == (503, SILENT_STORE, None)
    assert (busy.status_code, busy.headers.get("retry-after"), other.status_code) == (503, "5", 200)
    assert after.status_code == 200, after.text
    assert read_table(after).num_rows == 2
