"""Every answer that carries rows of data is Arrow, with the column types of the table it was read from
(`docs/design/data-path.md` §5).

Driven through the real viewer and search apps over real Lance tables on the ``dir`` catalog: the demo's stamped
datasets, its plain tables and their set-ups (`scripts/seed_demo_corpus.py`), a page table, and a small corpus every
search mode can rank (a full-text index, a vector on the row table, and a frame table with its own vector and caption).
Each answer is ``application/vnd.apache.arrow.stream``; every column it carries that its source table holds has that
table's type (a blob as its size alone: the rest of Lance's descriptor says where its bytes are kept, which no reader is
told); a text column the answer makes itself from a closed set is ``dictionary<int32, utf8>``; a score is what Lance
computed; and hits fused from corpora that type a column apart keep each corpus's type, as a union of them.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import lance
import lance_namespace
import lancedb
import numpy as np
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from scripts.seed_demo_corpus import ARCHIVE_NAMESPACE, OBSERVATIONS, page_image, seed, seed_archive
from search.api.dependencies import get_embedder
from search.core.config import SearchSettings
from search.main import create_search_app
from search.services.encoders.base import Deadline
from tests.arrow_answer import read_by_chunks, read_parts, read_tables
from tests.media_catalog import lakehouse_dir, namespace_client, write_table
from viewer.core.config import ViewerSettings, get_viewer_settings
from viewer.main import create_viewer_app
from workbench.arrow_answers import CLOSED_TEXT
from workbench.lancekit.blobs import is_blob_field
from workbench.media.lifespan import make_media_state


#: The text columns an answer makes itself from a closed set: a hit's provenance, a derived node's type, a neighbour's
#: direction, a waveform's cut. A column the answer passes on from its table keeps the table's type, whatever its name.
CLOSED = frozenset({"_dataset", "_table", "type", "direction", "cut"})

#: What a blob cell is answered as: its size, and nothing that says where its bytes are kept.
BLOB_CELL = ["size"]

#: What Lance computes a ranking by: a full-text score and a vector distance are float32.
SCORES = {"_score": pa.float32(), "_distance": pa.float32(), "_rrf": pa.float64(), "_rowid": pa.uint64()}

SURVEY = f"seeded~{'$'.join(ARCHIVE_NAMESPACE)}"
PAGES, RECORDINGS, FILMS, LETTERS = "lake~demo$corpus", "lake~demo$recordings", "lake~demo$films", "lake~demo$letters"


def _schemas(root: Path, namespace: list[str], *tables: str) -> list[pa.Schema]:
    """The schemas of ``tables``, each in ``namespace`` or, named ``<namespace>/<table>``, in that namespace beside it."""
    client = namespace_client(root)
    located = [(*namespace[:-1], *t.split("/")) if "/" in t else (*namespace, t) for t in tables]
    return [lance.dataset(namespace_client=client, table_id=list(table_id)).schema for table_id in located]


def _held_to_their_tables(answer: pa.Table, sources: list[pa.Schema], renamed: dict[str, str]) -> list[str]:
    """Each column of ``answer`` whose type is not its source table's (a blob answered as its size alone), or not what
    the answer makes it."""
    wrong: list[str] = []
    for field in answer.schema:
        name = renamed.get(field.name, field.name)
        source = next((s.field(name) for s in sources if name in s.names), None)
        expected: pa.DataType | None = None
        if source is not None and is_blob_field(source):
            if not pa.types.is_struct(field.type) or [f.name for f in field.type] != BLOB_CELL:
                wrong.append(f"{field.name}: {field.type} where a blob's size alone is answered")
            continue
        if pa.types.is_union(field.type):
            held = {s.field(name).type for s in sources if name in s.names}
            if len(held) < 2 or {child.type for child in field.type} != held:
                wrong.append(f"{field.name}: {field.type} where {sorted(map(str, held))} are held")
            continue
        if source is not None:
            expected = source.type
        elif field.name in CLOSED:
            expected = CLOSED_TEXT
        elif field.name in SCORES:
            expected = SCORES[field.name]
        if expected is not None and field.type != expected:
            wrong.append(f"{field.name}: {field.type} where {expected} is held")
    return wrong


class _Encoder:
    """Embeds every query as one unit vector: no model runs here."""

    def embed_text(self, texts: list[str], *, dim: int, deadline: Deadline) -> np.ndarray:
        return np.array([[1.0, 0.0] for _ in texts], dtype=np.float32)

    def embed_image(self, images: list[str], *, dim: int, deadline: Deadline) -> np.ndarray:
        return np.array([[1.0, 0.0] for _ in images], dtype=np.float32)


_SEARCHED = {
    "identity": {"key_fields": ["doc_id", "chunk_id"]},
    "document": {"table": "documents", "media_blob": "image"},
    "display": {"body": "text", "title": ["title"], "metadata": [{"field": "conf", "label": "Confidence"}]},
    "search": {
        "row_table": "chunks",
        "fts": {"table": "chunks", "column": "text"},
        "vectors": {
            "semantic": {"table": "chunks", "column": "vec", "dim": 2, "query_encoder": "text"},
            "scene": {"table": "frames", "column": "cvec", "dim": 2, "query_encoder": "text", "caption_source": "caption"},
        },
    },
}


@pytest.fixture(scope="module")
def viewer(tmp_path_factory: pytest.TempPathFactory) -> Iterator[tuple[TestClient, Path]]:
    root = tmp_path_factory.mktemp("answers")
    seed_archive(str(root / "archive"))
    lakehouse = {"root": str(root / "lake")}
    seed(lance_namespace.connect("dir", lakehouse), lancedb.connect_namespace("dir", lakehouse), "demo")
    write_table(
        root / "lake",
        ["demo", "scans", "pages"],
        pa.table(
            {"id": pa.array([0, 1], pa.int64()), "source_uri": ["a.png", "b.png"], "stage": ["raw", "raw"], "payload": lance.blob_array([b"\x89PNG", None])},
            schema=pa.schema([pa.field("id", pa.int64()), pa.field("source_uri", pa.string()), pa.field("stage", pa.string()), lance.blob_field("payload")]),
        ),
    )
    settings = ViewerSettings.model_validate(
        {
            "WORKBENCH_SOURCES": [
                {"kind": "namespace", "name": "seeded", "impl": "dir", "properties": {"root": str(root / "archive")}},
                {"kind": "rask", "name": "lake", "dir": lakehouse["root"], "identity": "none"},
            ],
        }
    )
    app = create_viewer_app(settings)
    app.dependency_overrides[get_viewer_settings] = lambda: settings
    with TestClient(app) as client:
        yield client, root


@pytest.fixture(scope="module")
def search(tmp_path_factory: pytest.TempPathFactory) -> Iterator[tuple[TestClient, Path]]:
    root = tmp_path_factory.mktemp("searched")
    rows = pa.table(
        {
            "doc_id": ["d1", "d2", "d3"],
            "chunk_id": pa.array([0, 1, 0], pa.int32()),
            "text": ["harbour harbour", "the harbour road", "a cart"],
            "conf": pa.array([0.5, 0.25, 0.75], pa.float32()),
            "vec": pa.array([[0.6, 0.8], [1.0, 0.0], [-1.0, 0.0]], pa.list_(pa.float32(), 2)),
        }
    )
    write_table(root, ["wh", "corpus", "chunks"], rows, descriptor=_SEARCHED).create_scalar_index("text", index_type="INVERTED")
    write_table(
        root,
        ["wh", "corpus", "documents"],
        pa.table(
            {"doc_id": ["d1", "d2", "d3"], "title": ["Ships", "Roads", "Carts"], "image": lance.blob_array([b"png"] * 3)},
            schema=pa.schema([pa.field("doc_id", pa.string()), pa.field("title", pa.large_string()), lance.blob_field("image")]),
        ),
    )
    frames = pa.table(
        {
            "doc_id": ["d1", "d2", "d3"],
            "chunk_id": pa.array([0, 1, 0], pa.int32()),
            "frame_idx": pa.array([0, 0, 0], pa.int32()),
            "caption": ["a harbour at dawn", "a road", "a cart"],
            "cvec": pa.array([[1.0, 0.0], [0.0, 1.0], [-1.0, 0.0]], pa.list_(pa.float32(), 2)),
        }
    )
    write_table(root, ["wh", "corpus", "frames"], frames)
    # A second corpus whose columns share names with the first's and not their types (a wider chunk id, a confidence
    # written as text), and whose hits are told apart by key fields the first does not have: two lines of one letter.
    other = pa.table(
        {
            "letter_id": ["e1", "e1"],
            "line": pa.array([0, 1], pa.int32()),
            "chunk_id": pa.array([0, 1], pa.int64()),
            "text": ["harbour lights", "the harbour wall"],
            "conf": ["high", "low"],
            "vec": pa.array([[1.0, 0.0], [0.0, 1.0]], pa.list_(pa.float32(), 2)),
        }
    )
    lone = {
        "identity": {"key_fields": ["letter_id", "line"]},
        "display": {"body": "text", "metadata": [*_SEARCHED["display"]["metadata"], {"field": "chunk_id", "label": "Chunk"}]},
        "search": {"row_table": "chunks", "fts": {"table": "chunks", "column": "text"}},
    }
    write_table(root, ["wh", "other", "chunks"], other, descriptor=lone).create_scalar_index("text", index_type="INVERTED")
    settings = SearchSettings.model_validate({**lakehouse_dir(str(root))})
    app = create_search_app(make_media_state(settings), settings)
    app.dependency_overrides[get_embedder] = lambda: _Encoder
    with TestClient(app) as client:
        yield client, root


type Ask = Callable[[TestClient], Any]

_CORPUS = {"dataset": "lake~wh$corpus"}

#: Each search mode, asked of the small corpus: its answer and the tables its columns come from.
SEARCHES: dict[str, tuple[Ask, tuple[str, ...]]] = {
    "fts": (lambda c: c.get("/api/search", params={"q": "harbour", "mode": "fts", **_CORPUS}), ("chunks", "documents")),
    "semantic": (lambda c: c.get("/api/search", params={"q": "harbour", "mode": "semantic", **_CORPUS}), ("chunks", "documents")),
    "hybrid": (lambda c: c.get("/api/search", params={"q": "harbour", "mode": "hybrid", **_CORPUS}), ("chunks", "documents")),
    "all": (lambda c: c.get("/api/search", params={"q": "harbour", "mode": "all", **_CORPUS}), ("chunks", "documents", "frames")),
    "scene": (lambda c: c.get("/api/search", params={"q": "harbour", "mode": "scene", **_CORPUS}), ("chunks", "documents", "frames")),
    "scene_fts": (lambda c: c.get("/api/search", params={"q": "harbour", "mode": "scene_fts", **_CORPUS}), ("chunks", "documents", "frames")),
    "image": (
        lambda c: c.post("/api/search", params=_CORPUS, data={"mode": "semantic", "n": "3"}, files={"image": ("q.png", page_image("Harbour", 0), "image/png")}),
        ("chunks", "documents"),
    ),
    "similar": (lambda c: c.get("/api/search/similar", params={"key": "d1/0", "space": "semantic", **_CORPUS}), ("chunks", "documents", "frames")),
    "fanned-out": (
        lambda c: c.get("/api/search", params=[("q", "harbour"), ("mode", "fts"), ("corpus", "lake~wh$corpus")]),
        ("chunks", "documents", "frames"),
    ),
    "fanned-out-mixed": (
        lambda c: c.get("/api/search", params=[("q", "harbour"), ("mode", "fts"), ("corpus", "lake~wh$corpus"), ("corpus", "lake~wh$other")]),
        ("chunks", "documents", "other/chunks"),
    ),
}


def _graph_node(client: TestClient) -> str:
    nodes = read_parts(
        client.get(f"/api/datasets/{SURVEY}/tables/{OBSERVATIONS}/graph", params={"shape": "edges", "source": "shipped_from", "target": "shipped_to"})
    )
    return str(nodes["nodes"].column("id")[0].as_py())


_EDGES = {"shape": "edges", "source": "shipped_from", "target": "shipped_to"}

#: Each viewer door that answers rows, asked of the demo: its answer, the source the tables are in and the tables its
#: columns come from, and the columns it answers under another name.
DOORS: dict[str, tuple[Ask, tuple[str, list[str], tuple[str, ...]], dict[str, str]]] = {
    "browse": (lambda c: c.get("/api/rows", params={"dataset": LETTERS}), ("lake", ["demo", "letters"], ("paragraphs",)), {}),
    "documents": (lambda c: c.get("/api/documents", params={"dataset": FILMS}), ("lake", ["demo", "films"], ("films",)), {}),
    "document": (lambda c: c.get("/api/documents/a93e5d1f0c7b2846", params={"dataset": FILMS}), ("lake", ["demo", "films"], ("films",)), {}),
    "doc-chunks": (
        lambda c: read_by_chunks(c, "/api/doc-chunks/c41f0e2a9b7d3e15", {"dataset": RECORDINGS})[1][0],
        ("lake", ["demo", "recordings"], ("segments",)),
        {"alignments": "alignments"},
    ),
    "lasso": (
        lambda c: c.post("/api/atlas/chunks", params={"dataset": PAGES}, json={"rowids": [0, 1, 2]}),
        ("lake", ["demo", "corpus"], ("chunks", "documents")),
        {},
    ),
    "by-key": (
        lambda c: c.post("/api/atlas/chunks/by-key", params={"dataset": PAGES}, json={"keys": [{"doc_id": "fe00cd746463ad2c", "keys": [1, 1]}]}),
        ("lake", ["demo", "corpus"], ("chunks", "documents")),
        {},
    ),
    "chunk": (lambda c: c.get("/api/atlas/chunk/fe00cd746463ad2c/1/1", params={"dataset": PAGES}), ("lake", ["demo", "corpus"], ("chunks", "documents")), {}),
    "plain-rows": (lambda c: c.get(f"/api/datasets/{SURVEY}/tables/{OBSERVATIONS}/rows"), ("archive", ARCHIVE_NAMESPACE, (OBSERVATIONS,)), {}),
    "plain-row": (lambda c: c.get(f"/api/datasets/{SURVEY}/tables/{OBSERVATIONS}/rows/0"), ("archive", ARCHIVE_NAMESPACE, (OBSERVATIONS,)), {}),
    "plain-blob-rows": (lambda c: c.get("/api/datasets/lake~demo$scans/tables/pages/rows"), ("lake", ["demo", "scans"], ("pages",)), {}),
    "plain-blob-row": (lambda c: c.get("/api/datasets/lake~demo$scans/tables/pages/rows/0"), ("lake", ["demo", "scans"], ("pages",)), {}),
    "node-rows": (
        lambda c: c.get(f"/api/datasets/{SURVEY}/tables/{OBSERVATIONS}/graph/rows", params={**_EDGES, "key": _graph_node(c)}),
        ("archive", ARCHIVE_NAMESPACE, (OBSERVATIONS,)),
        {},
    ),
    "derived-graph": (lambda c: c.get(f"/api/datasets/{SURVEY}/tables/{OBSERVATIONS}/graph", params=_EDGES), ("archive", ARCHIVE_NAMESPACE, ()), {}),
    "pages": (lambda c: c.get("/api/pages", params={"table": "lake~demo$scans$pages"}), ("lake", ["demo", "scans"], ("pages",)), {}),
    "diarization": (lambda c: c.get("/api/diarization/c41f0e2a9b7d3e15", params={"dataset": RECORDINGS}), ("lake", ["demo", "recordings"], ("turns",)), {}),
    "graph-subgraph": (
        lambda c: c.get("/api/graph/subgraph", params={"dataset": PAGES}),
        ("lake", ["demo", "corpus"], ("kg_entities", "kg_relationships")),
        {"id": "entity_id", "type": "entity_type", "mentions": "mention_count", "source": "source_entity_id", "target": "target_entity_id"},
    ),
    "neighbours": (
        lambda c: c.get("/api/neighbours", params={"dataset": PAGES, "key": ["fe00cd746463ad2c", "1", "1"]}),
        ("lake", ["demo", "corpus"], ("chunks", "documents")),
        {},
    ),
    "graph-search": (lambda c: c.get("/api/graph/search", params={"dataset": PAGES, "q": "arkivet"}), ("lake", ["demo", "corpus"], ("kg_entities",)), {}),
    "graph-entity": (
        lambda c: c.get(
            "/api/graph/entity",
            params={
                "dataset": PAGES,
                "id": read_tables(c.get("/api/graph/search", params={"dataset": PAGES, "q": "arkivet"}))[0].column("entity_id")[0].as_py(),
            },
        ),
        ("lake", ["demo", "corpus"], ("kg_entities", "kg_chunks")),
        {"start": "start_s", "end": "end_s"},
    ),
}


#: Every answer the test reads: each search mode of the search app, each door of the viewer.
CASES = [("search", mode) for mode in SEARCHES] + [("viewer", door) for door in DOORS]


@pytest.mark.parametrize(("service", "case"), CASES, ids=[f"{service}-{case}" for service, case in CASES])
def test_every_data_answer_is_arrow_in_its_tables_own_types(request: pytest.FixtureRequest, service: str, case: str) -> None:
    client, root = request.getfixturevalue(service)
    if service == "search":
        ask, tables = SEARCHES[case]
        renamed: dict[str, str] = {}
        source, namespace = root, ["wh", "corpus"]
    else:
        ask, (where, namespace, tables), renamed = DOORS[case]
        source = root / where

    response = ask(client)

    assert response.status_code == 200, response.text
    answers = read_tables(response)
    assert answers and all(a.num_rows > 0 for a in answers), [a.num_rows for a in answers]
    sources = _schemas(source, namespace, *tables)
    assert [_held_to_their_tables(a, sources, renamed) for a in answers] == [[] for _ in answers]
    if response.request.method == "POST":
        # A POST answer is never tagged, and no cache along the way keeps it (`workbench.lancekit.answers.UNKEPT`).
        assert response.headers.get("cache-control") == "no-store"
    if service == "search":
        assert answers[0].schema.field("_dataset").type == CLOSED_TEXT
    if case == "fanned-out-mixed":
        assert sorted(answers[0].column("_dataset").to_pylist()) == ["lake~wh$corpus", "lake~wh$corpus", "lake~wh$other", "lake~wh$other"]
