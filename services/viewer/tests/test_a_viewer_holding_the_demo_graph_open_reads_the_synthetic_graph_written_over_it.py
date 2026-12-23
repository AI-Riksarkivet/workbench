"""The demo Job writes the synthetic knowledge graph beside viewers already serving the page corpus's small one: a viewer
that holds the graph's tables open keeps answering, and answers the new graph at its next read.

Driven through the real viewer app over HTTP on the demo page corpus as the definition writes it
(`scripts/seed_demo_corpus.py`, the ten-entity graph), its graph read once, then the seed's own step
(`add_synthetic_graph`) run under it and the same doors asked again.
"""

from __future__ import annotations

from pathlib import Path

import lance_namespace
import lancedb
from fastapi.testclient import TestClient

from scripts.seed_demo_corpus import DEFAULT_WAREHOUSE, PAGES, add_synthetic_graph, pages_dataset, seed_dataset
from tests.arrow_answer import read_parts
from tests.media_catalog import lake, lakehouse_dir
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app


DATASET = lake(f"{DEFAULT_WAREHOUSE}${PAGES}")
#: The corpus's Arkivet, an entity of both graphs.
ARKIVET = "2c502610f5160dd8"


def test_a_viewer_holding_the_small_graph_open_answers_the_synthetic_one_once_the_seed_writes_it(tmp_path: Path) -> None:
    properties = {"root": str(tmp_path)}
    client = lance_namespace.connect("dir", properties)
    seed_dataset(client, lancedb.connect_namespace("dir", properties), [DEFAULT_WAREHOUSE, PAGES], pages_dataset())

    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(str(tmp_path)))), raise_server_exceptions=False) as viewer:

        def read() -> tuple[int, dict[str, object], int, int]:
            status = viewer.get("/api/graph/status", params={"dataset": DATASET})
            entity = viewer.get("/api/graph/entity", params={"dataset": DATASET, "id": f"Entity:{ARKIVET}"})
            neighbours = read_parts(entity)["neighbors"].num_rows if entity.status_code == 200 else -1
            return status.status_code, status.json() if status.status_code == 200 else {}, entity.status_code, neighbours

        before = read()
        add_synthetic_graph(client, [DEFAULT_WAREHOUSE, PAGES])
        after = read()

    assert before == (200, {"built": True, "entities": 10, "relations": 9, "mentions": 14, "videos": 3, "cut": None}, 200, 3)
    assert after == (200, {"built": True, "entities": 3000, "relations": 4968, "mentions": 7901, "videos": 3, "cut": None}, 200, 32)
