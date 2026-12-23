"""One kept answer takes at most half the pod's answer budget (`workbench.lancekit.answers.Answers.most_kept`), and the
knowledge graph's read is bounded by that half, so a graph read at its bound is kept beside the smaller answers kept
before it, and every door answers from the one build. What the budget counts of it is what it holds: nothing of the
memory Lance read it into. A viewer that keeps no answers refuses the graph, naming why, rather than building it again for
every door.

Driven through the real viewer app over HTTP on the demo page corpus with its synthetic graph of 3,000 entities
(`scripts/seed_demo_corpus.py`), written by the seed's own writer into a directory catalog standing in for a lakehouse.
The budget is shrunk rather than the tables grown, so the graph is read to its bound. A build is counted where it happens: the
graph's structure made, and a table's profile read.
"""

from __future__ import annotations

import gc
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import lance
import lance_namespace
import lancedb
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from scripts.seed_demo_corpus import DEFAULT_WAREHOUSE, PAGES, add_synthetic_graph, pages_dataset, seed_dataset
from tests.harbour import DATASET as HARBOUR
from tests.harbour import write_harbour
from tests.media_catalog import lake, lakehouse_dir
from viewer.api.v1.endpoints import derived_views as derived_views_doors
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from viewer.services import dataset_graph, derived_views
from viewer.services.dataset_graph import GraphStructure
from viewer.services.derived_views import Budget, TableProfile
from viewer.services.plain_rows import ROW_ID, ColumnView
from workbench.lancekit.answers import held_bytes
from workbench.lancekit.descriptor import GraphBinding


DATASET = lake(f"{DEFAULT_WAREHOUSE}${PAGES}")
PROFILE = f"/api/datasets/{DATASET}/tables/kg_chunks/profile"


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
    """How many times the graph's structure was made and a table's profile read, in this test."""
    counted = {"graph": 0, "profile": 0}
    structure, profile = dataset_graph.structure_of, derived_views_doors.profile_table

    def made(graph: GraphBinding, tables: dict[str, pa.Table]) -> GraphStructure:
        counted["graph"] += 1
        return structure(graph, tables)

    def profiled(ds: lance.LanceDataset, columns: list[ColumnView], table_name: str, *, within: Budget) -> TableProfile:
        counted["profile"] += 1
        return profile(ds, columns, table_name, within=within)

    monkeypatch.setattr(dataset_graph, "structure_of", made)
    monkeypatch.setattr(derived_views_doors, "profile_table", profiled)
    return counted


@pytest.fixture
def make_client(catalog: Path) -> Iterator[Callable[..., TestClient]]:
    clients: list[TestClient] = []

    def make(root: Path = catalog, **settings: object) -> TestClient:
        client = TestClient(create_viewer_app(ViewerSettings.model_validate({**lakehouse_dir(str(root)), **settings})))
        clients.append(client.__enter__())
        return client

    yield make
    for client in clients:
        client.__exit__(None, None, None)


@pytest.mark.parametrize(
    "budget",
    [
        pytest.param(1024 * 1024, id="read-into-its-relationships"),
        # Everything read is kept, so what is kept is as large as an answer may be.
        pytest.param(256 * 1024, id="read-into-its-entities-alone"),
    ],
)
def test_a_graph_read_at_its_bound_is_kept_beside_a_smaller_answer_kept_before_it(
    make_client: Callable[..., TestClient], builds: dict[str, int], budget: int
) -> None:
    client = make_client(WORKBENCH_ANSWER_BYTES=budget)
    profile = client.get(PROFILE)
    status = client.get("/api/graph/status", params={"dataset": DATASET})
    doors = [
        client.get("/api/graph/search", params={"dataset": DATASET, "q": "a"}).status_code,
        client.get("/api/graph/subgraph", params={"dataset": DATASET}).status_code,
        client.get("/api/graph/status", params={"dataset": DATASET}).status_code,
    ]
    again = client.get(PROFILE)

    assert (profile.status_code, status.status_code, doors, again.status_code) == (200, 200, [200, 200, 200], 200)
    assert status.json()["cut"].endswith(f"the read stopped at {budget // 2:,} bytes of values")
    assert builds == {"graph": 1, "profile": 1}


@pytest.mark.parametrize(
    ("named_by", "relationships", "budget"),
    [
        # A row without a key is no node, so the nodes hold rows of their own beside what the relationships say.
        pytest.param({"name": "said", "rank": "to"}, [{"type": "TOLD", "description": "said"}], 4_000_000, id="a-column-kept-for-two-of-them"),
        pytest.param({}, [{"type": kind} for kind in ("TOLD", "HEARD", "SAW", "MET")], 1_200_000, id="two-numbers-for-each-of-them"),
        # A null, or a row left out, gives every row read a bit in each column it is in.
        pytest.param({"name": "said"}, [], 2_000_000, id="the-bits-that-say-which-are-null"),
    ],
)
def test_a_graph_whose_one_table_is_several_things_in_it_is_built_once(
    make_client: Callable[..., TestClient], tmp_path: Path, builds: dict[str, int], named_by: dict[str, str], relationships: list[dict[str, str]], budget: int
) -> None:
    rows = 20_000
    said = [None if i == 1 else f"{i:06} {'x' * 40}" for i in range(rows)]
    people = pa.table({"no": [None, *range(1, rows)], "said": said, "to": [1, None, *range(3, rows + 1)]})
    told: dict[str, Any] = {"table": "people", "source": "Person", "target": "Person", "source_key": "no", "target_key": "to"}
    graph = {"nodes": [{"label": "Person", "table": "people", "key": "no", **named_by}], "relationships": [{**told, **one} for one in relationships]}
    write_harbour(tmp_path, graph, tables={"people": people})
    client = make_client(tmp_path, WORKBENCH_ANSWER_BYTES=budget)

    statuses = [client.get("/api/graph/status", params={"dataset": HARBOUR}).status_code for _ in range(3)]

    assert (statuses, builds["graph"]) == ([200] * 3, 1)


def test_a_kept_graph_holds_nothing_of_the_memory_its_tables_were_read_into(make_client: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch) -> None:
    """The columns of a Lance read lie in one allocation a batch, which any one of them holds whole, though the budget counts
    that column alone: so the graph's are its own. Arrow's pool counts what Arrow allocates, and nothing Lance does."""
    kept: list[GraphStructure] = []
    structure = dataset_graph.structure_of

    def made(graph: GraphBinding, tables: dict[str, pa.Table]) -> GraphStructure:
        kept.append(structure(graph, tables))
        return kept[-1]

    monkeypatch.setattr(dataset_graph, "structure_of", made)
    client = make_client(WORKBENCH_ANSWER_BYTES=64 * 1024 * 1024)
    gc.collect()
    before = pa.total_allocated_bytes()

    status = client.get("/api/graph/status", params={"dataset": DATASET})

    gc.collect()
    graph = kept.pop()
    columns = [*(table.rows for table in (*graph.drawn, *graph.passages)), *(pa.table(table.says) for table in graph.told)]
    assert (status.status_code, held_bytes(*columns) > 0) == (200, True)
    assert pa.total_allocated_bytes() - before >= held_bytes(*columns)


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
            "this viewer keeps no answers (WORKBENCH_ANSWER_BYTES is 0), and a dataset's graph is answered only from one it "
            "keeps: give the viewer an answer budget (the chart's media.viewer.answerBytes)",
        )
    ] * 2
    assert builds["graph"] == 0
