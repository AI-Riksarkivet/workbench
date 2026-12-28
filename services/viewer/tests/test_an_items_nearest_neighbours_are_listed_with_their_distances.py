"""An item of a described dataset lists the items nearest it: by the vectors the dataset declares, each with the distance
Lance answers and what that distance is.

Driven through the real viewer app over HTTP on the demo page corpus (`scripts/seed_demo_corpus.py`) with its pages'
embeddings written here as two numbers each, so every neighbour's place and distance is worked out by hand; with no
vector index, and with one built for another distance.
"""

from __future__ import annotations

import math
from collections.abc import Callable, Generator
from contextlib import AbstractContextManager, contextmanager
from pathlib import Path

import httpx
import lance
import lance_namespace
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from scripts.seed_demo_corpus import DOCUMENTS, pages_dataset, seed_dataset
from tests.arrow_answer import meta, read_table
from tests.media_catalog import lake, lakehouse_dir
from tests.stalled_storage import stalled
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from workbench.lancekit import scans
from workbench.lancekit.descriptor import Declared


NAMESPACE = ["wh", "pages"]
DATASET = lake("wh$pages")
#: The corpus's pages in the order they are written, by their key: a page's place is its speech's and its chunk's both.
PAGES = [(document["doc_id"], str(page), str(page)) for document in DOCUMENTS for page in range(len(document["pages"]))]
#: The first pages' vectors: one along x, one a little off it, one three times as long the same way, one across it; every
#: other page points the other way, and the last holds none.
VECTORS = [[1.0, 0.0], [1.0, 0.1], [3.0, 0.0], [0.0, 2.0]]

type Open = Callable[..., AbstractContextManager[TestClient]]


@pytest.fixture
def opened(tmp_path: Path) -> Open:
    """The corpus served, its vectors indexed by ``metric`` where one is named, declared unless ``declared`` is off, and in a
    table of their own beside the pages' where they stand ``apart``; ``last`` is the last page's."""

    @contextmanager
    def serve(*, metric: str | None = None, declared: bool = True, apart: bool = False, last: list[float] | None = None) -> Generator[TestClient]:
        corpus = pages_dataset()
        pages = corpus.tables["chunks"]
        vectors: list[list[float] | None] = [*VECTORS, *([[-5.0, 0.0]] * (pages.num_rows - len(VECTORS) - 1)), last]
        at = pages.schema.get_field_index("embedding")
        pages = pages.set_column(at, "embedding", pa.array(vectors, pa.list_(pa.float32(), 2)))
        description = corpus.declared if declared else corpus.declared.model_copy(update={"sampling": None})
        properties = {"root": str(tmp_path)}
        client = lance_namespace.connect("dir", properties)
        tables = {**corpus.tables, "chunks": pages}
        if apart:
            # Written in another order than the pages', so a row's place in one table says nothing of the other.
            tables["embeddings"] = pages.select([*corpus.declared.identity.key_fields, "embedding"]).take(pa.array(range(pages.num_rows - 1, -1, -1)))
            sampling = {"embeddings": {"table": "embeddings", "column": "embedding", "model": "m"}}
            description = Declared.model_validate({**corpus.declared.model_dump(), "sampling": sampling})
        written = corpus.model_copy(update={"tables": tables, "declared": description})
        seed_dataset(client, NAMESPACE, written)
        if metric is not None:
            chunks = lance.dataset(namespace_client=client, table_id=[*NAMESPACE, "chunks"])
            chunks.create_index("embedding", "IVF_FLAT", num_partitions=1, metric=metric)
        with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(tmp_path)))) as viewer:
            yield viewer

    return serve


def _ask(client: TestClient, *key: str, n: int = 3) -> httpx.Response:
    return client.get("/api/neighbours", params={"dataset": DATASET, "key": list(key), "n": n})


def _near(answer: httpx.Response) -> list[tuple[int, float]]:
    """Each neighbour's place among the corpus's pages and its distance, in the order answered."""
    assert answer.status_code == 200, answer.text
    return [(PAGES.index((r["doc_id"], str(r["speech_id"]), str(r["chunk_id"]))), r["_distance"]) for r in read_table(answer).to_pylist()]


@pytest.mark.parametrize("apart", [pytest.param(False, id="on-the-rows"), pytest.param(True, id="in-a-table-of-their-own")])
def test_an_items_neighbours_come_nearest_first_without_itself_each_with_its_cosine_distance(opened: Open, apart: bool) -> None:
    with opened(apart=apart) as client:
        answer = _ask(client, *PAGES[0])
        near = _near(answer)

    # Three times as long the same way is no distance at all in cosine; a tenth off it is 1 - 1/sqrt(1.01).
    assert [page for page, _ in near] == [2, 1, 3]
    assert [distance for _, distance in near] == pytest.approx([0.0, 1 - 1 / math.sqrt(1.01), 1.0], abs=1e-6)
    said = meta(read_table(answer), "neighbours")
    assert (said["metric"], said["vectors"], said["indexed"], said["why"]) == ("cosine", "embeddings.embedding" if apart else "chunks.embedding", False, None)
    titles = {document["doc_id"]: document["title"] for document in DOCUMENTS}
    assert read_table(answer).column("title").to_pylist() == [titles[PAGES[page][0]] for page, _ in near]


def test_an_indexed_column_is_ranked_by_the_distance_its_index_was_built_for(opened: Open) -> None:
    with opened(metric="l2", last=[0.0, 0.0]) as client:
        answer = _ask(client, *PAGES[0])
        near, near_zeros = _near(answer), _near(_ask(client, *PAGES[-1], n=1))

    # Lance's l2 is the squared distance: (0.1)², then 1², then 2². It compares places, so a vector of zeros has one.
    assert near == [(1, pytest.approx(0.01)), (len(PAGES) - 1, pytest.approx(1.0)), (2, pytest.approx(4.0))]
    assert near_zeros == [(0, pytest.approx(1.0))]
    said = meta(read_table(answer), "neighbours")
    assert (said["metric"], said["indexed"]) == ("l2", True)


@pytest.mark.parametrize(
    ("declared", "last", "why"),
    [
        pytest.param(False, [1.0, 0.0], "declares no embeddings", id="no-vectors-declared"),
        pytest.param(True, None, "holds no vector in chunks.embedding", id="an-item-with-none"),
        pytest.param(True, [math.nan, 1.0], "holds a vector in chunks.embedding with a value that is no number", id="no-number"),
        pytest.param(True, [0.0, 0.0], "holds a vector of zeros in chunks.embedding", id="zeros-where-directions-are-compared"),
    ],
)
def test_what_has_nothing_to_compare_by_answers_no_neighbour_and_says_why(opened: Open, declared: bool, last: list[float] | None, why: str) -> None:
    with opened(declared=declared, last=last) as client:
        answer = _ask(client, *PAGES[-1])

    assert answer.status_code == 200, answer.text
    table = read_table(answer)
    assert table.num_rows == 0
    assert why in meta(table, "neighbours")["why"]


def test_an_item_the_dataset_does_not_hold_is_not_found(opened: Open) -> None:
    with opened() as client:
        assert _ask(client, "00" * 8, "0", "0").status_code == 404


def test_vectors_no_index_answers_are_judged_before_they_are_read(opened: Open, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(scans, "FILTER_READ_BYTES", 1)
    with opened() as client:
        refused = _ask(client, *PAGES[0])
    with opened(metric="cosine") as client:
        answered = _ask(client, *PAGES[0])

    assert refused.status_code == 400, refused.text
    assert "'embedding'" in refused.text
    assert "past the 1 byte" in refused.text
    assert answered.status_code == 200, answered.text


@pytest.mark.parametrize("opens", [pytest.param(True, id="opening"), pytest.param(False, id="reading")])
def test_neighbours_in_storage_that_stopped_answering_are_given_up_in_time(opened: Open, monkeypatch: pytest.MonkeyPatch, opens: bool) -> None:
    with opened(metric="cosine") as client:
        with stalled(monkeypatch, opens=opens):
            late = _ask(client, *PAGES[0])
        after = _ask(client, *PAGES[0])

    told = "finding an item's neighbours took longer than 0.2 s and was given up; its storage may be slow to answer: try again"
    assert (late.status_code, late.json()["detail"]) == (503, told)
    assert [page for page, _ in _near(after)] == [2, 1, 3]
