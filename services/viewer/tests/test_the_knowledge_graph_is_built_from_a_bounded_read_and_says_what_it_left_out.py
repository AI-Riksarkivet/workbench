"""The knowledge graph's four tables are read within one bound, it is built in a derived build slot, and its status says what
the bound left out.

Driven through the real viewer app over HTTP on the demo page corpus (`scripts/seed_demo_corpus.py`), written by the
seed's own writer into a directory catalog standing in for a lakehouse, twice (two datasets, so two graphs are built
cold at once). The bounds are shrunk in the test rather than the tables grown: the rows a table is read to
(``STRUCTURE_ROWS``) and the bytes the four reads hold together (``READ_BYTES``).
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path

import lance
import lance_namespace
import lancedb
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from scripts.seed_demo_corpus import DEFAULT_WAREHOUSE, PAGES, pages_dataset, seed_dataset
from tests.arrow_answer import read_parts, read_table
from tests.media_catalog import lake, lakehouse_dir
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from viewer.services import dataset_graph, derived_views
from viewer.services.dataset_graph import GraphStructure
from workbench.lancekit.descriptor import GraphBinding


DATASET = lake(f"{DEFAULT_WAREHOUSE}${PAGES}")
#: The same corpus a second time: a second graph, built cold beside the first.
AGAIN = "pages-again"
#: The entity at the entities table's first row, which every even sample keeps.
ARKIVET = "2c502610f5160dd8"


@pytest.fixture(scope="module")
def catalog(tmp_path_factory: pytest.TempPathFactory) -> Path:
    root = tmp_path_factory.mktemp("catalog")
    properties = {"root": str(root)}
    client, connection = lance_namespace.connect("dir", properties), lancedb.connect_namespace("dir", properties)
    for name in (PAGES, AGAIN):
        seed_dataset(client, connection, [DEFAULT_WAREHOUSE, name], pages_dataset())
    return root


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


def _status(client: TestClient, dataset: str = DATASET) -> dict[str, object]:
    response = client.get("/api/graph/status", params={"dataset": dataset})
    assert response.status_code == 200, response.text
    return response.json()


def test_a_graph_within_the_bound_is_built_from_every_row_and_says_nothing_was_left_out(make_client: Callable[..., TestClient]) -> None:
    status = _status(make_client())

    assert status == {"built": True, "entities": 10, "relations": 9, "mentions": 14, "videos": 3, "cut": None}


def test_a_graph_past_the_row_cap_is_built_from_an_even_sample_and_its_doors_answer_from_it(
    make_client: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(dataset_graph, "STRUCTURE_ROWS", 4)
    client = make_client()

    status = _status(client)
    entity = client.get("/api/graph/entity", params={"dataset": DATASET, "id": f"Entity:{ARKIVET}"})
    found = client.get("/api/graph/search", params={"dataset": DATASET, "q": "ark"})

    assert status == {
        "built": True,
        "entities": 4,
        "relations": 4,
        "mentions": 4,
        "videos": 3,
        "cut": "kg_entities 4 of 10 rows, kg_relationships 4 of 9 rows, kg_mentions 4 of 14 rows, kg_chunks 4 of 10 rows read; "
        "a table is read as an even sample of at most 4 rows",
    }
    assert (entity.status_code, read_parts(entity)["entity"].column("name").to_pylist()) == (200, ["Arkivet"])
    assert (found.status_code, read_table(found).column("entity_id").to_pylist()) == (200, [f"Entity:{ARKIVET}"])


def test_the_four_tables_share_one_byte_budget_and_no_read_holds_past_it(make_client: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(derived_views, "READ_BYTES", 1)

    status = _status(make_client())

    assert status == {
        "built": True,
        "entities": 0,
        "relations": 0,
        "mentions": 0,
        "videos": 0,
        "cut": "kg_entities 0 of 10 rows, kg_relationships 0 of 9 rows, kg_mentions 0 of 14 rows, kg_chunks 0 of 10 rows read; the read stopped at 1 byte of values",
    }


def test_a_cold_graph_with_every_build_slot_taken_is_refused_with_retry_after(make_client: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch) -> None:
    real = dataset_graph.structure_of
    started, release = threading.Event(), threading.Event()

    def held(graph: GraphBinding, tables: dict[str, pa.Table]) -> GraphStructure:
        started.set()
        release.wait(10)
        return real(graph, tables)

    monkeypatch.setattr(dataset_graph, "structure_of", held)
    client = make_client(VIEWER_DERIVED_BUILDS=1)
    first: list[int] = []
    building = threading.Thread(target=lambda: first.append(client.get("/api/graph/status", params={"dataset": DATASET}).status_code))
    building.start()
    started.wait(10)

    busy = client.get("/api/graph/status", params={"dataset": lake(f"{DEFAULT_WAREHOUSE}${AGAIN}")})
    release.set()
    building.join()
    after = client.get("/api/graph/status", params={"dataset": lake(f"{DEFAULT_WAREHOUSE}${AGAIN}")})

    assert (first, busy.status_code, busy.headers.get("retry-after"), after.status_code) == ([200], 503, "5", 200)


def test_a_door_answered_from_a_thinned_build_is_tagged_apart_from_one_built_from_every_row(
    make_client: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch
) -> None:
    params = {"dataset": DATASET, "q": "ark"}
    whole = make_client().get("/api/graph/search", params=params).headers["etag"]
    monkeypatch.setattr(dataset_graph, "STRUCTURE_ROWS", 4)

    thinned = make_client().get("/api/graph/search", params=params, headers={"if-none-match": whole})

    assert (thinned.status_code, thinned.headers["etag"] != whole) == (200, True)


def test_a_deadline_passed_before_any_row_was_read_is_refused_with_503(make_client: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(derived_views, "DEADLINE_SECONDS", 0.0)

    response = make_client().get("/api/graph/status", params={"dataset": DATASET})

    assert (response.status_code, response.json().get("detail")) == (503, "this table did not answer within 0 s; try again")


def test_a_deadline_passed_after_the_entities_were_read_cuts_the_later_tables_and_says_so(
    make_client: Callable[..., TestClient], monkeypatch: pytest.MonkeyPatch
) -> None:
    real = derived_views._take
    # The clock the budget reads jumps past the read's share of the deadline once the entities are read, and stays
    # before the deadline itself, so the later reads are cut while the build still answers.
    skipped = [0.0]

    def clock() -> float:
        return time.monotonic() + skipped[0]

    def entities_then_late(ds: lance.LanceDataset, positions: list[int], projection: dict[str, str]) -> pa.Table:
        read = real(ds, positions, projection)
        if positions and "kg_entities" in ds.uri:
            skipped[0] = derived_views.DEADLINE_SECONDS * (derived_views.READ_SHARE + 1) / 2
        return read

    monkeypatch.setattr(derived_views, "clock", clock)
    monkeypatch.setattr(derived_views, "_take", entities_then_late)

    status = _status(make_client())

    assert status == {
        "built": True,
        "entities": 10,
        "relations": 0,
        "mentions": 0,
        "videos": 0,
        "cut": "kg_relationships 0 of 9 rows, kg_mentions 0 of 14 rows, kg_chunks 0 of 10 rows read; the read stopped after 10 s",
    }
