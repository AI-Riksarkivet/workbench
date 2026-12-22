"""The rows most like one are asked for by its key, whatever its columns hold: Lance compares no integer with text."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pyarrow as pa
import pytest

from tests.media_catalog import write_table
from tests.media_services import running


#: The second row is nearer the first than the third is.
_EMBEDDINGS = pa.array([[1.0, 0.0], [0.9, 0.1], [0.0, 1.0]], pa.list_(pa.float32(), 2))
_KEYS: dict[str, dict[str, pa.Array]] = {
    "doc_id/speech_id/chunk_id": {"doc_id": pa.array(["a", "a", "b"]), "speech_id": pa.array([0, 0, 1]), "chunk_id": pa.array([19, 20, 1])},
    "number": {"number": pa.array([7, 8, 9])},
}


@pytest.mark.parametrize(
    ("fields", "key", "expected"),
    [
        pytest.param("doc_id/speech_id/chunk_id", "a/0/19", (200, [["a", 0, 20], ["b", 1, 1]]), id="text-then-integers"),
        pytest.param("number", "7", (200, [[8], [9]]), id="an-integer-alone"),
        pytest.param("number", "seven", (422, "number is an integer, not 'seven'"), id="text-for-an-integer"),
        pytest.param("doc_id/speech_id/chunk_id", "a/0", (422, "a row's key here is doc_id, speech_id, chunk_id: 3 values, not 2"), id="a-value-short"),
    ],
)
def test_the_rows_most_like_one_are_found_by_its_key(fields: str, key: str, expected: tuple[int, Any], tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    names = fields.split("/")
    vectors = {"semantic": {"table": "rows", "column": "embedding", "dim": 2, "query_encoder": "text"}}
    descriptor = {"identity": {"key_fields": names, "doc_key": names[0]}, "searches": [{"name": "rows", "row_table": "rows", "vectors": vectors}]}
    write_table(tmp_path, ["wh", "corpus", "rows"], pa.table({**_KEYS[fields], "embedding": _EMBEDDINGS}), descriptor=descriptor)
    source = {"kind": "namespace", "name": "src", "impl": "dir", "properties": {"root": str(tmp_path)}}

    with running("search", {"WORKBENCH_SOURCES": [source], "WORKBENCH_DEFAULT_DATASET": "src~wh$corpus"}, monkeypatch) as client:
        answer = client.get("/api/search/similar", params={"key": key})

    found = (
        [list(row.values()) for row in pa.ipc.open_stream(answer.content).read_all().select(names).to_pylist()]
        if answer.is_success
        else answer.json()["detail"]
    )
    assert (answer.status_code, found) == expected
