"""One kept answer takes at most half the pod's answer budget (`workbench.lancekit.answers.Answers.most_kept`), and the
knowledge graph's read is bounded by that half, so a graph read at its bound is kept beside the smaller answers kept
before it, and every door answers from the one engine; a viewer that keeps no answers refuses the graph, naming why,
rather than building it again for every door.

Driven through the real viewer app over HTTP on the demo page corpus with its synthetic graph of 3,000 entities
(`scripts/seed_demo_corpus.py`), written by the seed's own writer into a directory catalog standing in for a lakehouse.
The budget is shrunk rather than the tables grown, so the graph is read to its bound. A build is counted where it happens: the engine made, and a
table's profile read.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator
from pathlib import Path

import lance
import lance_namespace
import lancedb
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient
from lance_csr import CypherEngine, GraphConfig

from scripts.seed_demo_corpus import DEFAULT_WAREHOUSE, PAGES, add_synthetic_graph, pages_dataset, seed_dataset
from tests.media_catalog import lake, lakehouse_dir
from viewer.api.v1.endpoints import derived_views as derived_views_doors
from viewer.api.v1.endpoints import graph
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from viewer.services import derived_views
from viewer.services.derived_views import Budget, TableProfile
from viewer.services.plain_rows import ROW_ID, ColumnView


DATASET = lake(f"{DEFAULT_WAREHOUSE}${PAGES}")
PROFILE = f"/api/datasets/{DATASET}/tables/kg_chunks/profile"
#: Small enough that the graph's read stops at its bound (three quarters of half of it), in the relationships.
BUDGET = 1024 * 1024


@pytest.fixture(scope="module")
def catalog(tmp_path_factory: pytest.TempPathFactory) -> Path:
    root = tmp_path_factory.mktemp("catalog")
    properties = {"root": str(root)}
    client = lance_namespace.connect("dir", properties)
    seed_dataset(client, lancedb.connect_namespace("dir", properties), [DEFAULT_WAREHOUSE, PAGES], pages_dataset())
    add_synthetic_graph(client, [DEFAULT_WAREHOUSE, PAGES])
    return root


@pytest.fixture
def builds(monkeypatch: pytest.MonkeyPatch) -> dict[str, int]:
    """How many times the graph's engine was made and a table's profile read, in this test."""
    counted = {"engine": 0, "profile": 0}
    engine, profile = graph.CypherEngine, derived_views_doors.profile_table

    def made(config: GraphConfig, tables: dict[str, pa.Table]) -> CypherEngine:
        counted["engine"] += 1
        return engine(config, tables)

    def profiled(ds: lance.LanceDataset, columns: list[ColumnView], table_name: str, *, within: Budget) -> TableProfile:
        counted["profile"] += 1
        return profile(ds, columns, table_name, within=within)

    monkeypatch.setattr(graph, "CypherEngine", made)
    monkeypatch.setattr(derived_views_doors, "profile_table", profiled)
    return counted


@pytest.fixture
def make_client(catalog: Path) -> Iterator[Callable[..., TestClient]]:
    clients: list[TestClient] = []

    def make(**settings: object) -> TestClient:
        client = TestClient(create_viewer_app(ViewerSettings.model_validate({**lakehouse_dir(str(catalog)), **settings})))
        clients.append(client.__enter__())
        return client

    yield make
    for client in clients:
        client.__exit__(None, None, None)


def test_a_graph_read_at_its_bound_is_kept_beside_a_smaller_answer_kept_before_it(make_client: Callable[..., TestClient], builds: dict[str, int]) -> None:
    client = make_client(WORKBENCH_ANSWER_BYTES=BUDGET)
    profile = client.get(PROFILE)
    status = client.get("/api/graph/status", params={"dataset": DATASET})
    doors = [
        client.get("/api/graph/search", params={"dataset": DATASET, "q": "a"}).status_code,
        client.get("/api/graph/subgraph", params={"dataset": DATASET}).status_code,
        client.get("/api/graph/status", params={"dataset": DATASET}).status_code,
    ]
    again = client.get(PROFILE)

    assert (profile.status_code, status.status_code, doors, again.status_code) == (200, 200, [200, 200, 200], 200)
    assert status.json()["cut"].endswith(f"the read stopped at {BUDGET // 2 * 3 // 4:,} bytes of values")
    assert builds == {"engine": 1, "profile": 1}


def test_a_read_holds_its_bound_when_the_rows_that_cross_it_are_wider_than_those_before(tmp_path: Path) -> None:
    """The chunk that crosses the bound starts with rows far wider than the rows read before it: what the read keeps of
    it is the longest start of it that fits, the same rows at each read."""
    rows = 304_000
    text = pa.array(["w" * 4_000 if 102_000 <= i < 104_000 else "n" for i in range(rows)])
    lance.write_dataset(pa.table({"text": text}), tmp_path / "widths.lance")
    ds = lance.dataset(tmp_path / "widths.lance")
    limit = 4 * 1024 * 1024

    def read() -> tuple[pa.Table, derived_views.ReadExtent]:
        return derived_views.read_spread(ds, {"text": "text"}, rows, within=derived_views.budget(), limit=limit)

    first, extent = read()
    again, _ = read()

    assert (first.nbytes <= limit, extent.cut) == (True, "the read stopped at 4 MiB of values")
    assert first.column(ROW_ID).equals(again.column(ROW_ID))


def test_a_viewer_that_keeps_no_answers_refuses_the_graph_and_says_why(make_client: Callable[..., TestClient], builds: dict[str, int]) -> None:
    client = make_client(WORKBENCH_ANSWER_BYTES=0)

    answers = [client.get("/api/graph/status", params={"dataset": DATASET}) for _ in range(2)]

    assert [(a.status_code, a.json()["detail"]) for a in answers] == [
        (
            503,
            "this viewer keeps no answers (WORKBENCH_ANSWER_BYTES is 0), and a knowledge graph is answered only from its kept "
            "engine: give the viewer an answer budget (the chart's media.viewer.answerBytes)",
        )
    ] * 2
    assert builds["engine"] == 0
