"""No answer says where a blob's bytes are kept (`workbench.lancekit.blobs`): a row is answered with each blob in it as its
size alone, one at the top of the table and one in a struct or a list alike.

Driven through the real viewer and search apps over a described dataset whose items and documents name a file outside
their tables, whole and in part, beside bytes kept in them, and one whose caption was a list of files before it was text,
read at that version. A whole file's size is not in its row, so a listing answers it as not known, and the door of the one
row, which opens the file, answers what it holds.
"""

from __future__ import annotations

import json
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import lance
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from search.core.config import SearchSettings
from search.main import create_search_app
from tests.arrow_answer import read_table, streams
from tests.media_catalog import lake, lakehouse_dir, write_table
from viewer.core.config import ViewerSettings, get_viewer_settings
from viewer.main import create_viewer_app
from workbench.lancekit.introspect import TableAt
from workbench.media.lifespan import make_media_state


DATASET = lake("wh$letters")
#: The external file's name, which no answer holds, and its bytes.
KEPT_AS, HELD = "kept-out-of-sight.bin", b"external bytes"
WHOLE, PART, INLINE, EMPTY = {"size": None}, {"size": 5}, {"size": 2}, {"size": 0}

DESCRIBED = {
    "identity": {"key_fields": ["doc_id", "chunk_id"]},
    "document": {"table": "documents", "media_blob": "media"},
    "display": {"body": "text", "title": ["title"]},
    "search": {"row_table": "chunks"},
}


def _blobs(*values: object) -> pa.Array:
    return lance.blob_array(list(values))


def _in_a_struct(blobs: pa.Array) -> pa.StructArray:
    return pa.StructArray.from_arrays([blobs, pa.array(range(len(blobs)))], fields=[lance.blob_field("image"), pa.field("n", pa.int64())])


def _in_a_list(values: pa.Array, offsets: list[int]) -> pa.ListArray:
    held = lance.blob_field("item")
    item = held if values.type == held.type else pa.field("item", values.type)
    return pa.ListArray.from_arrays(pa.array(offsets, pa.int32()), values, type=pa.list_(item))


@pytest.fixture(scope="module")
def catalog(tmp_path_factory: pytest.TempPathFactory) -> Path:
    root = tmp_path_factory.mktemp("kept")
    kept = root / "media" / KEPT_AS
    kept.parent.mkdir()
    kept.write_bytes(HELD)
    whole, part = kept.resolve().as_uri(), lance.Blob.from_uri(kept.resolve().as_uri(), position=3, size=5)
    chunks = {
        "doc_id": pa.array(["d1", "d2"]),
        "chunk_id": pa.array([0, 0], pa.int32()),
        "text": pa.array(["harbour lights", "the harbour wall"]),
        "clip": _blobs(whole, None),
        "cuts": _in_a_list(_blobs(whole, part, b"in"), [0, 3, 3]),
    }
    documents = {
        "doc_id": pa.array(["d1", "d2"]),
        "title": pa.array(["Lights", "Walls"]),
        "media": _blobs(whole, b"in"),
        "parts": _in_a_struct(_blobs(part, whole)),
        "scans": _in_a_list(_blobs(whole, b""), [0, 2, 2]),
        "sheets": _in_a_list(_in_a_struct(_blobs(whole, None)), [0, 1, 2]),
    }
    for name, columns in (("chunks", chunks), ("documents", documents)):
        schema = pa.schema([lance.blob_field(n) if n in ("clip", "media") else pa.field(n, column.type) for n, column in columns.items()])
        write_table(root, ["wh", "letters", name], pa.table(columns, schema=schema), descriptor=DESCRIBED if name == "chunks" else None, external=True)
    return root


@pytest.fixture(scope="module")
def viewer(catalog: Path) -> Iterator[TestClient]:
    settings = ViewerSettings.model_validate(lakehouse_dir(catalog))
    app = create_viewer_app(settings)
    app.dependency_overrides[get_viewer_settings] = lambda: settings
    with TestClient(app) as client:
        yield client


OF_A_CHUNK = {"clip": {"size": len(HELD)}, "cuts": [WHOLE, PART, INLINE]}
OF_A_DOCUMENT = {"media": WHOLE, "parts": {"image": PART, "n": 0}, "scans": [WHOLE, EMPTY], "sheets": [{"image": WHOLE, "n": 0}]}
TABLES = f"/api/datasets/{DATASET}/tables"

type Ask = Callable[[TestClient], Any]

#: Each door that answers a table's every column: what is asked, and the first item's blobs as it answers them.
DOORS: dict[str, tuple[Ask, dict[str, object]]] = {
    "an-items-row": (lambda c: c.get("/api/row", params={"dataset": DATASET, "key": ["d1", "0"]}), OF_A_CHUNK),
    "a-table": (lambda c: c.get(f"{TABLES}/documents/rows"), OF_A_DOCUMENT),
    "a-tables-row": (lambda c: c.get(f"{TABLES}/documents/rows/0"), {**OF_A_DOCUMENT, "media": {"size": len(HELD)}}),
    # Media columns are read by no query, and named beside its answer.
    "sql": (lambda c: c.post(f"/api/datasets/{DATASET}/query", json={"language": "sql", "text": "SELECT * FROM documents ORDER BY doc_id"}), {}),
}


@pytest.mark.parametrize(("ask", "expected"), DOORS.values(), ids=DOORS)
def test_a_row_says_how_large_its_blobs_are_and_never_where_they_lie(viewer: TestClient, ask: Ask, expected: dict[str, object]) -> None:
    response = ask(viewer)

    assert response.status_code == 200, response.text
    assert KEPT_AS.encode() not in response.content
    answer = streams(response.content)[0]
    row = next(row for row in answer.to_pylist() if row["doc_id"] == "d1")
    assert {name: row[name] for name in (*OF_A_CHUNK, *OF_A_DOCUMENT) if name in row} == expected


#: A dataset whose lines are captioned by a text, in a column that listed files at the table's first version.
CAPTIONED = lake("wh$captioned")
_CAPTIONED = {
    "identity": {"key_fields": ["doc_id", "line"]},
    "search": {"row_table": "lines", "fts": {"table": "lines", "column": "text"}},
    "display": {"body": "text", "caption": "said"},
}


@pytest.fixture(scope="module")
def when_it_listed_files(catalog: Path) -> dict[str, str]:
    """The captioned dataset as a page names it at the version whose captions were files."""
    kept = (catalog / "media" / KEPT_AS).resolve().as_uri()
    lines = {"doc_id": ["d1", "d1"], "line": [0, 1], "text": ["harbour lights", "the harbour wall"], "said": _in_a_list(_blobs(kept), [0, 1, 1])}
    schema = pa.schema([("doc_id", pa.string()), ("line", pa.int64()), ("text", pa.string()), ("said", lines["said"].type)])
    ds = write_table(catalog, ["wh", "captioned", "lines"], pa.table(lines, schema=schema), external=True)
    first = TableAt.of(ds).written
    ds.drop_columns(["said"])
    ds.add_columns({"said": "'a caption'"})
    ds.create_scalar_index("text", "INVERTED")
    ds.update_schema_metadata({"lance_media.descriptor": json.dumps(_CAPTIONED)})
    return {"dataset": CAPTIONED, "at": f"lines@{first}"}


@pytest.fixture(scope="module")
def search(catalog: Path) -> Iterator[TestClient]:
    settings = SearchSettings.model_validate(lakehouse_dir(catalog))
    with TestClient(create_search_app(make_media_state(settings), settings)) as client:
        yield client


#: Each door that answers a described item: what the viewer, or search, answers of the first line.
ITEMS: dict[str, Callable[[TestClient, TestClient, dict[str, str]], Any]] = {
    "items": lambda viewer, _, page: viewer.get("/api/rows", params=page),
    "picked": lambda viewer, _, page: viewer.post("/api/atlas/chunks", params=page, json={"rowids": [0]}),
    "by-key": lambda viewer, _, page: viewer.post("/api/atlas/chunks/by-key", params=page, json={"keys": [{"doc_id": "d1", "keys": ["0"]}]}),
    "search": lambda _, search, page: search.get("/api/search", params={**page, "q": "lights", "mode": "fts"}),
}


@pytest.mark.parametrize("ask", ITEMS.values(), ids=ITEMS)
def test_a_caption_that_was_a_list_of_files_tells_their_sizes_alone_at_the_version_that_held_them(
    viewer: TestClient, search: TestClient, when_it_listed_files: dict[str, str], ask: Callable[[TestClient, TestClient, dict[str, str]], Any]
) -> None:
    now, then = ask(viewer, search, {"dataset": CAPTIONED}), ask(viewer, search, when_it_listed_files)

    assert (now.status_code, then.status_code) == (200, 200), then.text
    assert KEPT_AS.encode() not in then.content
    assert [read_table(answer).column("said")[0].as_py() for answer in (now, then)] == ["a caption", [WHOLE]]
