"""The knowledge graph's doors answer within a deadline, and an id outside the writer's contract names no entity.

Driven through the real viewer app over HTTP on the demo page corpus (`scripts/seed_demo_corpus.py`), written by the
seed's own writer into a directory catalog standing in for a lakehouse, its entities joined by one whose id carries a
quote: an entity's clips, neighbours and co-occurrences are the rows the corpus holds; the Cypher console answers a
write, a syntax error and a query past its deadline with its ``error`` and no rows; an entity whose queries pass their
deadline answers what it holds and says it stopped; and an id outside the writer's contract names no entity.
"""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import lance_namespace
import lancedb
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from scripts.seed_demo_corpus import DEFAULT_WAREHOUSE, PAGES, pages_dataset, seed_dataset
from tests.arrow_answer import meta, read_parts, read_table
from tests.media_catalog import lake, lakehouse_dir
from viewer.api.v1.endpoints import graph
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app


DATASET = lake(f"{DEFAULT_WAREHOUSE}${PAGES}")
#: The demo's "Protokoll": three pages name it, one relationship each way, five entities share a page with it.
PROTOKOLL = "440c156b24095d08"
#: An id that would end a single-quoted Cypher literal and add a clause of its own, held by a row of the entities.
QUOTED = "440c156b24095d08' OR true OR '"


@pytest.fixture(scope="module")
def catalog(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """The demo page corpus, its entities with one more whose id is :data:`QUOTED`."""
    root = tmp_path_factory.mktemp("catalog")
    corpus = pages_dataset()
    entities = corpus.tables["kg_entities"]
    quoted = pa.table({"entity_id": [QUOTED], "name": ["Citat"], "entity_type": ["OTHER"], "mention_count": [0]}, schema=entities.schema)
    tables = {**corpus.tables, "kg_entities": pa.concat_tables([entities, quoted])}
    properties = {"root": str(root)}
    client, connection = lance_namespace.connect("dir", properties), lancedb.connect_namespace("dir", properties)
    seed_dataset(client, connection, [DEFAULT_WAREHOUSE, PAGES], corpus.model_copy(update={"tables": tables}))
    return root


@pytest.fixture
def client(catalog: Path) -> Iterator[TestClient]:
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(str(catalog))))) as client:
        yield client


def _entity(client: TestClient, entity_id: str) -> tuple[dict[str, list[dict[str, object]]], dict[str, pa.Table], dict[str, str]]:
    response = client.get(f"/api/graph/entity/{entity_id}", params={"dataset": DATASET})
    assert response.status_code == 200, response.text
    parts = read_parts(response)
    return {name: table.to_pylist() for name, table in parts.items()}, parts, dict(response.headers)


def test_an_entity_answers_the_clips_neighbours_and_cooccurrences_the_corpus_holds(client: TestClient) -> None:
    rows, _, headers = _entity(client, PROTOKOLL)

    assert rows == {
        "entity": [{"entity_id": PROTOKOLL, "name": "Protokoll", "entity_type": "CONCEPT", "mention_count": 3}],
        "clips": [
            {
                "chunk_id": "a7419c0b2d5e8f31:0",
                "doc_id": "a7419c0b2d5e8f31",
                "title": "Sjöfartshandlingar 1701",
                "start": 0.0,
                "end": 0.0,
                "text": "Protokoll rörande sjöfart och tullens uppbörd i hamnen under sommaren.",
            },
            {
                "chunk_id": "b2c8e5417d90a6f4:1",
                "doc_id": "b2c8e5417d90a6f4",
                "title": "Domboksregister 1688",
                "start": 0.0,
                "end": 0.0,
                "text": "Protokoll från tinget: nämnden avkunnade dom i tvist om fiskevatten.",
            },
            {
                "chunk_id": "fe00cd746463ad2c:0",
                "doc_id": "fe00cd746463ad2c",
                "title": "Landskapshandlingar 1663",
                "start": 0.0,
                "end": 0.0,
                "text": "Protokoll hållet vid Arkivet den tredje maj, rörande jordeböcker och skatt.",
            },
        ],
        "neighbors": [
            {"entity_id": "6ecf940b79c8c44a", "name": "Sjöfart", "entity_type": "CONCEPT", "description": "records", "direction": "out"},
            {"entity_id": "2c502610f5160dd8", "name": "Arkivet", "entity_type": "ORG", "description": "keeps", "direction": "in"},
        ],
        # Each shares one page with it: ties are listed by id.
        "cooccur": [
            {"entity_id": "2c502610f5160dd8", "name": "Arkivet", "shared": 1},
            {"entity_id": "64f015c42bf5831e", "name": "Nämnden", "shared": 1},
            {"entity_id": "6ecf940b79c8c44a", "name": "Sjöfart", "shared": 1},
            {"entity_id": "a96528a41c25686d", "name": "Hamnen", "shared": 1},
            {"entity_id": "ab27eeb56facec88", "name": "Tinget", "shared": 1},
        ],
    }
    assert headers["cache-control"] == "private, no-cache"


@pytest.mark.parametrize(
    ("query", "seconds", "error"),
    [
        pytest.param(
            "CREATE (n:Entity {entity_id: 'x'}) RETURN n",
            graph.QUERY_SECONDS,
            "NotImplementedError: Unsupported Cypher feature: CREATE (line 1, column 1). lance-csr runs read-only queries.",
            id="write",
        ),
        pytest.param(
            "MATCH (e:Entity RETURN e",
            graph.QUERY_SECONDS,
            "ValueError: Cypher syntax error at line 1, column 17: expected '{' or ')', found 'RETURN'",
            id="syntax",
        ),
        pytest.param("MATCH (e:Entity) RETURN e.name", 0.0, "the graph's query stopped at its deadline of 0 s", id="past-deadline"),
    ],
)
def test_the_console_answers_a_query_it_cannot_run_with_its_error_and_no_rows(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, query: str, seconds: float, error: str
) -> None:
    monkeypatch.setattr(graph, "QUERY_SECONDS", seconds)

    response = client.post("/api/graph/cypher", params={"dataset": DATASET}, json={"query": query})

    answer = read_table(response)
    assert (response.status_code, answer.num_rows, answer.num_columns) == (200, 0, 0)
    assert (meta(answer, "built"), meta(answer, "error")) == (True, error)


def test_an_entity_whose_queries_pass_their_deadline_answers_its_row_and_says_they_stopped(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(graph, "QUERY_SECONDS", 0.0)

    rows, parts, headers = _entity(client, PROTOKOLL)

    assert rows == {
        "entity": [{"entity_id": PROTOKOLL, "name": "Protokoll", "entity_type": "CONCEPT", "mention_count": 3}],
        "clips": [],
        "neighbors": [],
        "cooccur": [],
    }
    assert meta(parts["entity"], "cut") == "the graph's query stopped at its deadline of 0 s"
    # Not tagged: the browser asks again rather than keep what the deadline cut.
    assert (headers.get("etag"), headers["cache-control"]) == (None, "no-store")


def test_an_id_that_would_end_a_quoted_literal_names_no_entity(client: TestClient) -> None:
    rows, _, _ = _entity(client, QUOTED)

    assert rows == {"entity": [], "clips": [], "neighbors": [], "cooccur": []}
