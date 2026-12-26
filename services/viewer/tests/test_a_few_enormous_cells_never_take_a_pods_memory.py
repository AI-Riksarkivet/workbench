"""A table of ordinary rows and a few enormous cells is read holding a few cells, at the doors of the viewer and search.

The cells are of one letter repeated, so the table's files are small and nothing tells of them before they are read: read
together, as Lance reads a batch, the sixteen here take 384 MiB.
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx
import lance
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from tests.arrow_answer import read_table
from tests.held import peak_of
from tests.media_catalog import lake, lakehouse_dir, write_table
from tests.media_services import running


MIB = 1024 * 1024
ROWS, LONG, CELL = 400, 16, 24 * MIB
PLAIN = f"/api/datasets/{lake('w$plain')}/tables/notes"
CORPUS = {"dataset": lake("w$corpus")}
DESCRIPTOR = {
    "identity": {"key_fields": ["doc_id", "part"], "doc_key": "doc_id"},
    "document": {"table": "documents", "media_blob": "media", "kind": "image"},
    "display": {"title": ["title"], "body": "text", "metadata": [{"field": "summary", "label": "Summary"}]},
    "search": {"row_table": "chunks", "fts": {"table": "chunks", "column": "words"}, "filterable": ["part"]},
}


def _cells(short: str) -> pa.Array:
    long = "a" * CELL
    return pa.array([long if n < LONG else f"{short} {n}" for n in range(ROWS)], pa.large_string())


@pytest.fixture(scope="module")
def catalog(tmp_path_factory: pytest.TempPathFactory) -> Path:
    root = tmp_path_factory.mktemp("enormous")
    numbers = pa.array(range(ROWS), pa.int64())
    words = [f"common word{n}" for n in range(ROWS)]
    write_table(root, ["w", "plain", "notes"], pa.table({"id": numbers, "x": numbers, "note": _cells("note")}))
    chunks = {"doc_id": ["d0"] * ROWS, "part": numbers, "text": _cells("text"), "words": words, "title": words}
    write_table(root, ["w", "corpus", "chunks"], pa.table(chunks), descriptor=DESCRIPTOR).create_scalar_index("words", "INVERTED")
    documents = [pa.array([f"d{n}" for n in range(ROWS)]), _cells("about"), lance.blob_array([b"x"] * ROWS)]
    fields = [pa.field("doc_id", pa.string()), pa.field("summary", pa.large_string()), lance.blob_field("media")]
    write_table(root, ["w", "corpus", "documents"], pa.table(documents, schema=pa.schema(fields)))
    return root


@pytest.fixture
def client(request: pytest.FixtureRequest, catalog: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    with running(request.param, lakehouse_dir(catalog), monkeypatch) as client:
        # Opened before anything is counted.
        client.get("/api/datasets")
        yield client


@pytest.mark.parametrize(
    ("client", "path", "asked", "rows"),
    [
        pytest.param("viewer", f"{PLAIN}/rows", {"limit": 200}, 200, id="a plain table's page"),
        pytest.param("viewer", f"{PLAIN}/atlas", {"x": "x", "y": "id", "label": "note"}, None, id="a view set up on it"),
        pytest.param("viewer", "/api/rows", {**CORPUS, "per_page": 50}, 50, id="a described dataset's rows"),
        pytest.param("viewer", "/api/documents", {**CORPUS, "per_page": 50}, 50, id="its documents"),
        pytest.param("search", "/api/search", {**CORPUS, "q": "common", "mode": "fts", "n": 200}, 200, id="its search"),
    ],
    indirect=["client"],
)
def test_a_read_holds_a_few_of_the_cells_it_answers_from(client: TestClient, path: str, asked: dict[str, Any], rows: int | None) -> None:
    answer, peak = peak_of(lambda: client.get(path, params=asked))

    assert answer.status_code == 200, answer.text[:300]
    assert peak < 300 * MIB
    assert rows is None or read_table(answer).num_rows == rows


@pytest.mark.parametrize("client", ["viewer"], indirect=True)
def test_a_text_past_what_one_answer_holds_is_cut_and_said(client: TestClient) -> None:
    answer = client.post("/api/atlas/chunks", params=CORPUS, json={"rowids": list(range(60))})

    texts = read_table(answer).column("text").to_pylist()
    assert ({len(text) for text in texts[:LONG]}, texts[LONG:]) == ({MIB + 1}, [f"text {n}" for n in range(LONG, 60)])
    assert _summary(answer)["cut"] == [
        {"bound": "each text", "value": "to 1,048,577 characters"},
        {"bound": "each text of a document", "value": "to 559,240 characters"},
    ]


@pytest.mark.parametrize("client", ["viewer"], indirect=True)
def test_a_sort_by_enormous_cells_among_the_rows_its_width_is_judged_by_is_refused_with_its_bound(client: TestClient) -> None:
    refused = client.get(f"{PLAIN}/rows", params={"sort": "note", "limit": 5})

    assert refused.status_code == 400
    said = refused.json()["detail"]
    assert said.startswith("sorting by 'note' holds about ")
    assert said.endswith(" of its long cells, past the 144 MiB a sort may hold; search or page it unsorted instead")


def _summary(answer: httpx.Response) -> dict[str, Any]:
    return json.loads(answer.headers["x-read-summary"])
