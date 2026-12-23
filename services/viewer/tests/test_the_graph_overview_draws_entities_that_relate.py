"""The knowledge graph's overview is a graph: the entities it draws are the ones that relate to each other, not the most
mentioned ones, whose relationships may lie outside the bound; and its edges say what kind of relationship they are and
how many it stands for.

Driven through the real viewer app over HTTP on the demo page corpus with its synthetic graph
(`scripts/seed_demo_corpus.py`), and on a small graph written over the corpus's own through the same catalog.
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Iterator
from pathlib import Path

import lance_namespace
import lancedb
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from scripts.seed_demo_corpus import DEFAULT_WAREHOUSE, PAGES, add_synthetic_graph, pages_dataset, seed_dataset
from tests.arrow_answer import read_parts
from tests.media_catalog import lake, lakehouse_dir
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app


DATASET = lake(f"{DEFAULT_WAREHOUSE}${PAGES}")


def _overview(viewer: TestClient, limit: int) -> tuple[list[dict[str, object]], list[dict[str, object]]]:
    answer = viewer.get("/api/graph/subgraph", params={"dataset": DATASET, "limit": limit})
    assert answer.status_code == 200, answer.text
    parts = read_parts(answer)
    return parts["nodes"].to_pylist(), parts["edges"].to_pylist()


@pytest.fixture
def synthetic(tmp_path: Path) -> Iterator[TestClient]:
    properties = {"root": str(tmp_path)}
    client = lance_namespace.connect("dir", properties)
    seed_dataset(client, lancedb.connect_namespace("dir", properties), [DEFAULT_WAREHOUSE, PAGES], pages_dataset())
    add_synthetic_graph(client, [DEFAULT_WAREHOUSE, PAGES])
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(str(tmp_path))))) as viewer:
        yield viewer


def test_every_entity_of_a_large_graphs_overview_relates_to_another_one_drawn(synthetic: TestClient) -> None:
    nodes, edges = _overview(synthetic, 120)

    assert len(nodes) == 120
    drawn = {node["id"] for node in nodes}
    joined = Counter(end for edge in edges for end in (edge["source"], edge["target"]))
    assert drawn == set(joined)
    # A web and not one star: more relationships than a tree of the same entities holds.
    assert len(edges) > len(nodes)


def _entity(n: int) -> str:
    return f"{n:016x}"


@pytest.fixture
def small(tmp_path: Path) -> Iterator[TestClient]:
    """Three entities that relate (1 to 2 twice, once each way round; 2 to 3) and two much-mentioned ones that relate to
    nothing; the relationships carry their type."""
    corpus = pages_dataset()
    entities = pa.table(
        {
            "entity_id": [_entity(n) for n in range(1, 6)],
            "name": ["Ada", "Hamnen", "Tinget", "Alone", "Apart"],
            "entity_type": ["PERSON", "GEO", "EVENT", "PERSON", "PERSON"],
            "mention_count": [1, 1, 1, 90, 80],
        },
        schema=corpus.tables["kg_entities"].schema,
    )
    relationships = pa.table(
        {
            "source_entity_id": [_entity(1), _entity(2), _entity(2)],
            "target_entity_id": [_entity(2), _entity(1), _entity(3)],
            "relationship_type": ["WORKS_AT", "EMPLOYS", None],
            "description": ["Ada works at Hamnen.", "Hamnen employs Ada.", None],
        }
    )
    tables = {**corpus.tables, "kg_entities": entities, "kg_relationships": relationships}
    properties = {"root": str(tmp_path)}
    client, connection = lance_namespace.connect("dir", properties), lancedb.connect_namespace("dir", properties)
    seed_dataset(client, connection, [DEFAULT_WAREHOUSE, PAGES], corpus.model_copy(update={"tables": tables}))
    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(str(tmp_path))))) as viewer:
        yield viewer


def test_the_entities_that_relate_come_first_and_the_rest_fill_what_the_bound_leaves(small: TestClient) -> None:
    within, _ = _overview(small, 3)
    past, _ = _overview(small, 4)

    assert {node["name"] for node in within} == {"Ada", "Hamnen", "Tinget"}
    assert {node["name"] for node in past} == {"Ada", "Hamnen", "Tinget", "Alone"}


def test_what_runs_from_one_entity_to_another_is_an_edge_and_what_runs_back_is_another(small: TestClient) -> None:
    _, edges = _overview(small, 10)

    assert edges == [
        {"source": f"Entity:{_entity(1)}", "target": f"Entity:{_entity(2)}", "description": "Ada works at Hamnen.", "type": "WORKS_AT", "weight": 1.0},
        {"source": f"Entity:{_entity(2)}", "target": f"Entity:{_entity(1)}", "description": "Hamnen employs Ada.", "type": "EMPLOYS", "weight": 1.0},
        {"source": f"Entity:{_entity(2)}", "target": f"Entity:{_entity(3)}", "description": "", "type": "", "weight": 1.0},
    ]
