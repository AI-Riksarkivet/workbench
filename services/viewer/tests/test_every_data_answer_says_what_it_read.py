"""Every data answer of the viewer says what it read, in its `X-Read-Summary` header (`workbench.lancekit.read_summary`).

Driven through the real viewer app over HTTP on real Lance tables: a plain table's page says its door, its table and
version, what was asked in words, its rows and columns, and the bytes read for it, which are the store's own count; a
kept answer says so with what reading it cost, and a 304 leaves the browser's copy its own summary; a bound that cut a
read is named with its value; bytes nothing counts are left out; a refused read says nothing; and a summary is bounded,
however many long names a table holds. Every door of a described dataset that reads its tables names the ones it read.
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any, cast

import lance
import lance_namespace
import lancedb
import pyarrow as pa
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from scripts.seed_demo_corpus import pages_dataset, seed_dataset
from tests.arrow_answer import meta, read_parts, read_table
from tests.media_catalog import lake, lakehouse_dir
from viewer.api import security
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from viewer.services import plain_rows
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.read_summary import MAX_HEADER_BYTES
from workbench.media.state import dataset_handle


ROWS = "/api/datasets/survey~/tables/survey/rows"
ROWS_DOOR = "/api/datasets/{dataset_id}/tables/{table}/rows"
CALLER = LakehouseCaller(subject="keycloak~caller", admitted=frozenset({"survey"}))
AFTER_2690 = {"filter": json.dumps({"column": "year", "op": "gte", "value": "2690"}), "limit": 4}


@pytest.fixture
def survey(tmp_path: Path) -> lance.LanceDataset:
    rows = pa.table({"year": pa.array(range(1700, 2700), pa.int64()), "note": [f"entry {i} åäö" for i in range(1000)]})
    return lance.write_dataset(rows, str(tmp_path / "survey.lance"), data_storage_version="2.2")


@pytest.fixture
def client(survey: lance.LanceDataset) -> Iterator[TestClient]:
    source = {"kind": "tables", "name": "survey", "uri": survey.uri}
    app = create_viewer_app(ViewerSettings.model_validate({"WORKBENCH_SOURCES": [source]}))
    app.dependency_overrides[security._deps.lakehouse_caller] = lambda: CALLER
    with TestClient(app) as client:
        yield client


@pytest.fixture
def held(client: TestClient) -> lance.LanceDataset:
    """The open the app reads the survey through for the caller, whose store counts every byte read."""
    app = cast("FastAPI", client.app)
    return dataset_handle(app.state.resources, "survey~", CALLER).dataset("survey")


def _said(answer: Any) -> dict[str, Any]:
    return json.loads(answer.headers["x-read-summary"])


def test_a_page_of_rows_says_its_table_what_was_asked_and_what_reading_it_took(client: TestClient) -> None:
    said = _said(client.get(ROWS, params=AFTER_2690))

    assert (said["door"], said["tables"]) == (ROWS_DOOR, [{"table": "survey~survey", "version": 1}])
    assert said["asked"] == "year is at least 2690, rows 1 to 4"
    assert (said["columns"], said["rows"]) == (["year", "note"], 4)
    assert said["ms"] > 0
    assert said.keys().isdisjoint({"kept", "cut"})


def test_the_bytes_said_are_the_stores_own_count_and_left_out_where_nothing_counts_them(client: TestClient, held: lance.LanceDataset) -> None:
    held.io_stats_incremental()  # The open's own reads, which are no read's.

    page = _said(client.get(ROWS, params={"offset": 100, "limit": 7}))
    counted = held.io_stats_incremental().read_bytes
    ordered = _said(client.get(ROWS, params={"sort": "note"}))  # judged on a random read, whose bytes Lance never tells

    assert page["bytes"] == counted > 0
    assert "bytes" not in ordered


def test_a_kept_answer_says_what_reading_it_cost_and_a_304_leaves_the_copy_its_own_summary(client: TestClient) -> None:
    first = client.get(ROWS)
    again = _said(client.get(ROWS))
    unchanged = client.get(ROWS, headers={"If-None-Match": first.headers["etag"]})

    read = _said(first)
    assert (again["bytes"], again["kept"]["bytes"]) == (0, read["bytes"])
    assert 0 < again["kept"]["ms"] <= read["ms"]
    assert {name: again[name] for name in ("tables", "asked", "columns", "rows")} == {name: read[name] for name in ("tables", "asked", "columns", "rows")}
    assert unchanged.status_code == 304
    assert "x-read-summary" not in unchanged.headers
    assert float(unchanged.headers["x-read-unchanged"]) > 0


def test_a_bound_that_cut_a_read_is_named_with_its_value_each_time_it_is_answered(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(plain_rows, "FILTER_COUNT_BYTES", 0)

    read, kept = _said(client.get(ROWS, params=AFTER_2690)), _said(client.get(ROWS, params=AFTER_2690))

    cut = [{"bound": "count of a filter's rows", "value": "0 MiB on disk"}]
    assert (read["cut"], kept["cut"], "kept" in kept) == (cut, cut, True)


def test_a_refused_read_says_nothing_of_what_it_opened(client: TestClient) -> None:
    refused = client.get(ROWS, params={"q": "entry"})  # no full-text index

    assert refused.status_code == 400
    assert "x-read-summary" not in refused.headers


def test_a_summary_is_bounded_whatever_its_table_is_named_and_says_how_much_it_left_out(tmp_path: Path) -> None:
    names = [f"{'å' * 100}{i}" for i in range(40)]
    table = lance.write_dataset(pa.table({name: [1] for name in names}), str(tmp_path / "wide.lance"), data_storage_version="2.2")
    source = {"kind": "tables", "name": "survey", "uri": table.uri}
    with TestClient(create_viewer_app(ViewerSettings.model_validate({"WORKBENCH_SOURCES": [source]}))) as client:
        answer = client.get("/api/datasets/survey~/tables/wide/rows")

    said = _said(answer)
    assert len(answer.headers["x-read-summary"]) <= MAX_HEADER_BYTES
    assert said["tables"] == [{"table": "survey~wide", "version": 1}]
    assert said["columns"] == names[: len(said["columns"])]
    assert len(said["columns"]) + said["more_columns"] == 40


def test_each_door_of_a_described_dataset_names_the_tables_it_read(tmp_path: Path) -> None:
    properties = {"root": str(tmp_path)}
    seed_dataset(lance_namespace.connect("dir", properties), lancedb.connect_namespace("dir", properties), ["wh", "pages"], pages_dataset())
    dataset = lake("wh$pages")
    items, graph = {"chunks", "documents"}, {"kg_entities", "kg_chunks", "kg_mentions", "kg_relationships"}

    with TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(tmp_path)))) as client:

        def ask(path: str, **params: object) -> Any:
            return client.get(f"/api/{path}", params=cast("dict[str, Any]", {"dataset": dataset, **params}))

        rows = ask("rows")
        key = [str(value) for value in read_table(rows).select(["doc_id", "speech_id", "chunk_id"]).to_pylist()[0].values()]
        related = read_parts(ask("graph/subgraph"))["edges"].to_pylist()[0]
        pair = [related["source"], related["target"]]
        points, parts = ask("atlas/points"), ask(f"doc-chunks/{key[0]}")
        spans = [{name: read_table(found).to_pylist()[0][name] for name in ("id", "fragment", "start", "end")} for found in (points, parts)]
        answers = {
            "rows": (rows, items),
            "documents": (ask("documents"), {"documents"}),
            "document": (ask(f"documents/{key[0]}"), {"documents"}),
            "row": (ask("row", key=key), items),
            "atlas status": (ask("atlas/status"), {"chunks"}),
            "atlas points": (points, {"chunks"}),
            "atlas chunk": (ask(f"atlas/points/{spans[0]['id']}", **spans[0]), {"chunks"}),
            "atlas sample": (ask("atlas/sample", version=meta(read_table(points), "version")), {"chunks"}),
            "picked": (client.post("/api/atlas/chunks", params={"dataset": dataset}, json={"rowids": [0, 1]}), items),
            "parts": (parts, {"chunks"}),
            "parts chunk": (ask(f"doc-chunks/{key[0]}/{spans[1]['id']}", **spans[1]), {"chunks"}),
            "topics": (ask("topics"), {"topics"}),
            "graph": (ask("graph/subgraph"), graph),
            "graph search": (ask("graph/search", q="harbour"), graph),
            "graph neighbours": (
                client.post("/api/graph/neighbours", params={"dataset": dataset}, json={"entity_id": pair[0], "shown": [], "limit": 5}),
                graph,
            ),
            "graph paths": (ask("graph/paths", **{"from": pair[0], "to": pair[1]}), graph),
            "graph rows": (client.post("/api/graph/rows", params={"dataset": dataset}, json={"entity_ids": pair}), graph | {"chunks"}),
            "neighbours": (ask("neighbours", key=key), items),
            "check": (client.get(f"/api/datasets/{dataset}/check"), items | graph),
            "history": (client.get(f"/api/datasets/{dataset}/history", params={"table": "chunks"}), {"chunks"}),
        }
        newer = client.get(f"/api/datasets/{dataset}/versions")

    named = {door: {table["table"].removeprefix(f"{dataset}$") for table in _said(answer)["tables"]} for door, (answer, _) in answers.items()}
    assert named == {door: tables for door, (_, tables) in answers.items()}
    assert all(_said(answer)["asked"] for answer, _ in answers.values())
    # Both read manifests, whose bytes nothing counts: not known, never none.
    assert not {"bytes"} & (_said(newer).keys() | _said(answers["history"][0]).keys())
