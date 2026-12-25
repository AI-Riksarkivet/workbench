"""A search is narrowed by the filters that the app's Filters form writes, on every kind of column that it offers."""

from __future__ import annotations

import json
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from typing import Any, Final

import pyarrow as pa
import pytest

from tests.media_catalog import write_table
from tests.media_services import running


#: The file of what the form writes for a column, an operator and a typed value, which its own test holds it to.
_WRITTEN: Final = Path(__file__).parents[3] / "frontend/app/src/lib/explore/column-filter.cases.json"

#: Three rows for each column of those filters, the second holding the value that they name.
_ROWS: Final[dict[str, list[object]]] = {
    "note": ["it's 500", "it's 50%", "grain"],
    "order": [9007199254740992, 9007199254740993, 9007199254740994],
    "share of all": [0.25, 0.5, 0.75],
    "Open": [False, True, False],
    "day": [date(2026, 1, 30), date(2026, 1, 31), date(2026, 2, 1)],
    "seen at": [datetime(2026, 1, 31, hour, tzinfo=UTC) for hour in (11, 12, 13)],
    "opens": [time(11), time(12), time(13)],
}

#: The rows of those three that each operator admits.
_ADMITTED: Final = {"=": [1], "!=": [0, 2], "<": [0], ">": [2], ">=": [1, 2], "equals": [1], "starts": [0, 1], "contains": [1]}

_DESCRIPTOR: Final[dict[str, Any]] = {
    "identity": {"key_fields": ["row"]},
    "display": {"body": "note"},
    "search": {"row_table": "rows", "filterable": ["topic", "row", *_ROWS]},
}

#: Each of those columns by a type of its kind.
_TYPES: Final = [
    pytest.param([pa.string(), pa.int64(), pa.float64(), pa.date32(), pa.timestamp("us"), pa.time64("us")], id="the usual types"),
    pytest.param(
        [pa.dictionary(pa.int32(), pa.string()), pa.uint64(), pa.float32(), pa.date64(), pa.timestamp("ms", "Europe/Stockholm"), pa.time32("s")],
        id="the others of a kind",
    ),
    pytest.param([pa.large_string(), pa.decimal128(20, 0), pa.decimal256(40, 2), pa.date32(), pa.timestamp("ns"), pa.time32("ms")], id="exact numbers"),
]


def _columns(types: list[pa.DataType]) -> dict[str, pa.Array]:
    held = dict(zip([name for name in _ROWS if name != "Open"], types, strict=True)) | {"Open": pa.bool_()}
    return {name: pa.array(_ROWS[name]).cast(held[name]) for name in _ROWS}


@pytest.mark.parametrize("types", _TYPES)
def test_each_column_offered_is_filtered_by_what_its_kind_is_written_as(types: list[pa.DataType], tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    written = json.loads(_WRITTEN.read_text())
    columns = _columns(types)
    # No filter compares a duration, and none can name the last.
    unoffered = {"kept for": pa.array([timedelta(1)] * 3), "a`b": pa.array([1, 2, 3])}
    rows = pa.table({"row": pa.array([0, 1, 2], pa.int32()), "topic_l0": ["all"] * 3, **columns, **unoffered})
    write_table(tmp_path, ["wh", "corpus", "rows"], rows, descriptor=_DESCRIPTOR)
    source = {"kind": "namespace", "name": "src", "impl": "dir", "properties": {"root": str(tmp_path)}}
    served = {"WORKBENCH_SOURCES": [source], "WORKBENCH_DEFAULT_DATASET": "src~wh$corpus"}

    with running("viewer", served, monkeypatch) as viewer:
        offered = {column["name"]: column["type"] for column in viewer.get("/api/columns").json()}
    with running("search", served, monkeypatch) as search:
        answers = {case["clause"]: search.get("/api/search", params={"topic": "all", "where": case["clause"]}) for case in written}

    assert offered == {"row": "number", "topic_l0": "text"} | {case["column"]["name"]: case["column"]["type"] for case in written}
    assert {clause: answer.status_code for clause, answer in answers.items()} == dict.fromkeys(answers, 200)
    found = {clause: sorted(pa.ipc.open_stream(answer.content).read_all().column("row").to_pylist()) for clause, answer in answers.items()}
    assert found == {case["clause"]: _ADMITTED[case["op"]] for case in written}


@pytest.mark.parametrize("types", _TYPES)
def test_a_declared_filter_finds_the_rows_that_hold_its_value_whatever_kind_its_column_is(
    types: list[pa.DataType], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A request names a declared filter by its column and gives its value as text (``?order=7``)."""
    rows = pa.table({"row": pa.array([0, 1, 2], pa.int32()), "topic_l0": ["all"] * 3, **_columns(types)})
    write_table(tmp_path, ["wh", "corpus", "rows"], rows, descriptor=_DESCRIPTOR)
    source = {"kind": "namespace", "name": "src", "impl": "dir", "properties": {"root": str(tmp_path)}}
    given = {
        "note": "it's 50%",
        "order": "9007199254740993",
        "share of all": "0.5",
        "Open": "true",
        "day": "2026-01-31",
        "seen at": "2026-01-31T12:00:00Z",
        "opens": "12:00:00",
    }

    with running("search", {"WORKBENCH_SOURCES": [source], "WORKBENCH_DEFAULT_DATASET": "src~wh$corpus"}, monkeypatch) as search:
        answers = {name: search.get("/api/search", params={"topic": "all", name: value}) for name, value in given.items()}
        no_number = search.get("/api/search", params={"topic": "all", "row": "many"})

    assert {name: answer.status_code for name, answer in answers.items()} == dict.fromkeys(given, 200)
    found = {name: tuple(pa.ipc.open_stream(answer.content).read_all().column("row").to_pylist()) for name, answer in answers.items()}
    assert found == dict.fromkeys(given, (1,))
    assert (no_number.status_code, no_number.json()["detail"]) == (400, "the filter compares 'many' with a column that holds a whole number")
