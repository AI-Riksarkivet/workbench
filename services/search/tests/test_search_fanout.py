"""A search of several datasets (``?corpus=a&corpus=b``) fuses their hits by rank, and refuses or fails where one of them does."""

from __future__ import annotations

from collections.abc import Generator, Mapping
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Final, cast

import lance
import pyarrow as pa
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from httpx import Response

from search.services.fuse import RRF_SCORE
from tests.media_catalog import write_table
from tests.media_services import running


_SEARCHED: Final[dict[str, Any]] = {
    "identity": {"key_fields": ["doc_id"]},
    "display": {"body": "text"},
    "search": {"row_table": "chunks", "fts": {"table": "chunks", "column": "text"}},
}


def _dataset(root: Path, name: str, text: str, column: str, *, positions: bool = True, descriptor: Mapping[str, Any] | None = _SEARCHED) -> lance.LanceDataset:
    """Five rows of ``text``, which hold ``column`` too, as the dataset ``name`` in the catalog at ``root``."""
    rows = {"doc_id": [f"{name}{n}" for n in range(5)], "text": [text] * 5, column: [1] * 5}
    table = write_table(root, ["wh", name, "chunks"], pa.table(rows), descriptor=descriptor)
    table.create_scalar_index("text", index_type="INVERTED", with_position=positions)
    return table


@pytest.fixture(scope="module")
def catalog(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """Two datasets to search, the second of which matches better by its own scores, and two with nothing to search."""
    root = tmp_path_factory.mktemp("catalog")
    _dataset(root, "a", "a ship sails", "only_a")
    _dataset(root, "b", "ship ship ship", "only_b", positions=False)
    _dataset(root, "plain", "a ship sails", "only_plain", descriptor=None)
    _dataset(root, "unsearched", "a ship sails", "only_unsearched", descriptor={"identity": {"key_fields": ["doc_id"]}})
    return root


@contextmanager
def _asking(root: Path, monkeypatch: pytest.MonkeyPatch) -> Generator[TestClient]:
    source = {"kind": "namespace", "name": "src", "impl": "dir", "properties": {"root": str(root)}}
    with running("search", {"WORKBENCH_SOURCES": [source], "WORKBENCH_DEFAULT_DATASET": "src~wh$a"}, monkeypatch) as client:
        yield TestClient(cast("FastAPI", client.app), raise_server_exceptions=False)


def _search(client: TestClient, *datasets: str, **asked: str) -> Response:
    return client.get("/api/search", params={"corpus": [f"src~wh${name}" for name in datasets], "q": "ship", "mode": "fts"} | asked)


def _hits(answer: Response) -> list[dict[str, Any]]:
    assert answer.status_code == 200, answer.text
    return pa.ipc.open_stream(answer.content).read_all().to_pylist()


def test_the_best_of_each_dataset_come_first_whatever_their_scores(catalog: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The scores of two indexes cannot be compared: by them, the second dataset's five hits would come first."""
    with _asking(catalog, monkeypatch) as client:
        hits = _hits(_search(client, "a", "b", n="4"))

    assert sorted(hit["_dataset"] for hit in hits) == ["src~wh$a", "src~wh$a", "src~wh$b", "src~wh$b"]
    assert max(hit["_score"] for hit in hits if hit["_dataset"] == "src~wh$a") < min(hit["_score"] for hit in hits if hit["_dataset"] == "src~wh$b")


def test_a_dataset_named_twice_counts_once(catalog: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Counted twice, its hits would come before those of a dataset named once."""
    with _asking(catalog, monkeypatch) as client:
        hits = _hits(_search(client, "a", "b", "a"))

    best_of_a, best_of_b = (max(hit[RRF_SCORE] for hit in hits if hit["_dataset"] == f"src~wh${name}") for name in ("a", "b"))
    assert best_of_a == best_of_b


def test_a_dataset_with_nothing_to_search_is_left_out(catalog: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    with _asking(catalog, monkeypatch) as client:
        beside_another, alone = (_hits(_search(client, *names)) for names in (("plain", "a", "unsearched"), ("plain", "unsearched")))

    assert {hit["_dataset"] for hit in beside_another} == {"src~wh$a"}
    assert alone == []


@pytest.mark.parametrize(
    ("datasets", "asked", "refused"),
    [
        (["a", "b"], {"filter": '{"column": "only_a", "op": "eq", "value": "1"}'}, (422, "src~wh$b: the table has no column 'only_a' to filter by")),
        (["a", "b"], {"phrase": "true"}, (400, "src~wh$b: this dataset's text index keeps no word positions, so it cannot find a phrase")),
        (["a", "b"], {"table": "pages"}, (400, "src~wh$a: dataset declares no searchable table 'pages' — declared: default")),
        (["a", "gone"], {}, (404, "src~wh$gone: dataset 'src~wh$gone' holds no table")),
    ],
    ids=["a filter", "a phrase", "a table", "a dataset that is not there"],
)
def test_what_one_dataset_refuses_the_search_refuses_and_names_it(
    datasets: list[str], asked: dict[str, str], refused: tuple[int, str], catalog: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The hits of the others alone would look like all there are."""
    with _asking(catalog, monkeypatch) as client:
        answer = _search(client, *datasets, **asked)

    assert (answer.status_code, answer.json()["detail"] if answer.is_error else "") == refused


def test_a_dataset_that_fails_fails_the_search(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _dataset(tmp_path, "a", "a ship sails", "only_a")
    damaged = _dataset(tmp_path, "b", "a ship sails", "only_b")
    damaged.delete("doc_id = 'b0'")
    for deletions in (Path(damaged.uri.removeprefix("file:")) / "_deletions").iterdir():
        deletions.write_bytes(b"<html>502 Bad Gateway</html>")
    with _asking(tmp_path, monkeypatch) as client:
        answers = [_search(client, "a", "b").status_code for _ in range(2)]

    assert answers == [500, 500]
