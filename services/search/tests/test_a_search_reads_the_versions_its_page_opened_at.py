"""A search reads every table at the versions the request names (`at=<table>@<version>`), as a dataset's page reads them.

Driven through the real search app over HTTP on the demo page corpus (`scripts/seed_demo_corpus.py`'s ``pages``), whose
pages table is written again with a page no version before held: a full-text search for its word finds nothing at the
versions the page opened at, finds it at the new ones and at the latest, a tag of the latest's hits is no 304 at the
old versions, a version cleanup removed is refused 410 by name, and so are versions that predate a table the description
names, even the one a search that fails to read it answers without; every door taking ``at=`` refuses a malformed one.
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from datetime import timedelta
from pathlib import Path
from typing import Any

import lance
import lance_namespace
import lancedb
import pytest
from fastapi.testclient import TestClient
from pydantic import BaseModel, ConfigDict

from scripts.seed_demo_corpus import _page_row, _pages_table, page_image, pages_dataset, seed_dataset
from search.core.config import SearchSettings
from search.main import create_search_app
from tests.arrow_answer import read_table
from tests.media_catalog import lake, lakehouse_dir, lakehouse_rest
from tests.stand_in_lakehouse import stand_in_lakehouse
from workbench.lancekit.introspect import TableAt
from workbench.media.lifespan import make_media_state


DATASET = lake("wh$pages")
NAMESPACE = ["wh", "pages"]
TITLE = "Zebrafinch notes"
NEW = {"doc_id": "ab00000000000001", "title": TITLE, "pages": ["The zebrafinch sings at dawn."], "topics": [("Fauna", "Birds")]}
#: No model is asked by a full-text search; the settings name one, as search's always do.
NO_MODEL = "http://127.0.0.1:9"


class Searched(BaseModel):
    model_config = ConfigDict(arbitrary_types_allowed=True)

    client: TestClient
    namespace: lance_namespace.LanceNamespace
    old: list[str]
    new: list[str]


def _versions(client: lance_namespace.LanceNamespace) -> list[str]:
    tables = client.list_tables(lance_namespace.ListTablesRequest(id=NAMESPACE)).tables
    return [f"{name}@{TableAt.of(lance.dataset(namespace_client=client, table_id=[*NAMESPACE, name])).written}" for name in tables]


@pytest.fixture
def searched(tmp_path: Any) -> Iterator[Searched]:
    properties = {"root": str(tmp_path)}
    client = lance_namespace.connect("dir", properties)
    seed_dataset(client, lancedb.connect_namespace("dir", properties), NAMESPACE, pages_dataset())
    settings = SearchSettings.model_validate({**lakehouse_dir(tmp_path), "WORKBENCH_EMBED_URL": NO_MODEL, "WORKBENCH_RERANK_URL": NO_MODEL})
    with TestClient(create_search_app(make_media_state(settings), settings)) as search:
        old = _versions(client)
        chunks = lance.dataset(namespace_client=client, table_id=[*NAMESPACE, "chunks"])
        lance.write_dataset(_pages_table([_page_row(NEW, 0, page_image(TITLE, 0), (0.5, 0.5), 0)]), chunks.uri, mode="append")
        yield Searched(client=search, namespace=client, old=old, new=_versions(client))


def _search(client: TestClient, at: list[str] | None, etag: str | None = None) -> Any:
    params = {"dataset": DATASET, "q": "zebrafinch", "mode": "fts", "n": 5} | ({} if at is None else {"at": at})
    return client.get("/api/search", params=params, headers={} if etag is None else {"If-None-Match": etag})


def _texts(answer: Any) -> list[str]:
    assert answer.status_code == 200, answer.text
    return read_table(answer).column("text").to_pylist() if answer.content else []


def test_a_search_finds_what_the_versions_it_names_hold_and_says_which_it_read(searched: Searched) -> None:
    latest = _search(searched.client, None)
    at_old = _search(searched.client, searched.old, latest.headers["etag"])
    at_new = _search(searched.client, searched.new)

    assert (_texts(at_old), _texts(at_new), _texts(latest)) == ([], NEW["pages"], NEW["pages"])
    # What each says it read (`X-Read-Summary`): the hits at the new versions are those the latest's search left kept.
    read, kept = (json.loads(answer.headers["x-read-summary"]) for answer in (at_old, at_new))
    versions = {f"{DATASET}${name}": int(version) for name, version, _ in (at.split("@") for at in searched.old)}
    assert {table["table"]: table["version"] for table in read["tables"]} == {name: versions[name] for name in (f"{DATASET}$chunks", f"{DATASET}$documents")}
    assert (read["door"], read["asked"], read["rows"]) == ("/api/search", "“zebrafinch” by keyword, the best 5", 0)
    assert "bytes" not in read  # A full-text search's bytes are counted by nothing.
    assert ("kept" in read, "bytes" in kept["kept"], kept["bytes"]) == (False, False, 0)


def test_a_version_cleanup_removed_is_refused_410_by_name(searched: Searched) -> None:
    lance.dataset(namespace_client=searched.namespace, table_id=[*NAMESPACE, "chunks"]).cleanup_old_versions(older_than=timedelta(0), delete_unverified=True)

    gone = _search(searched.client, searched.old)

    version = int(next(v for v in searched.old if v.startswith("chunks@")).split("@")[1])
    assert gone.status_code == 410, gone.text
    assert (gone.json()["table"], gone.json()["version"]) == ("chunks", version)


def test_versions_that_predate_a_table_the_description_names_are_refused_410_by_name(searched: Searched) -> None:
    """Its documents' fields are decoration a search answers without when their table fails to open; versions read before
    the dataset's description named that table are no such failure, but the page's to read again."""
    predating = [version for version in searched.old if not version.startswith("documents@")]

    gone = _search(searched.client, predating)

    assert gone.status_code == 410, gone.text
    assert (gone.json()["type"], gone.json()["table"]) == ("about:blank#version-gone", "documents")
    assert "version" not in gone.json()


def test_a_version_gone_is_said_though_the_catalog_was_away_as_the_searchs_tables_were_first_opened(tmp_path: Path) -> None:
    """A search whose tables could not be opened to key its answer is run all the same, and opens them itself: the gone
    documents are then no decoration to leave out either."""
    properties = {"root": str(tmp_path)}
    directory = lance_namespace.connect("dir", properties)
    seed_dataset(directory, lancedb.connect_namespace("dir", properties), NAMESPACE, pages_dataset())
    with stand_in_lakehouse(tmp_path) as lakehouse:
        settings = SearchSettings.model_validate({**lakehouse_rest(lakehouse.url), "WORKBENCH_EMBED_URL": NO_MODEL, "WORKBENCH_RERANK_URL": NO_MODEL})
        with TestClient(create_search_app(make_media_state(settings), settings)) as search:
            opened = _versions(directory)
            answered = _search(search, opened)
            lakehouse.describes_unavailable = 1
            gone = _search(search, [version for version in opened if not version.startswith("documents@")])

    assert answered.status_code == 200, answered.text
    assert lakehouse.describes_unavailable == 0
    assert gone.status_code == 410, gone.text
    assert gone.json()["table"] == "documents"


#: What each door taking ``at=`` is sent besides it: enough for it to read the dataset.
DOORS = [
    pytest.param("GET", "/api/search", {"q": "zebrafinch", "mode": "fts"}, None, id="GET /api/search"),
    pytest.param("POST", "/api/search", {}, {"q": "zebrafinch", "mode": "fts"}, id="POST /api/search"),
    pytest.param("GET", "/api/search/similar", {"key": "x"}, None, id="GET /api/search/similar"),
]


def test_every_door_that_reads_a_dataset_takes_at(searched: Searched) -> None:
    published = {
        (method.upper(), path): {p["name"] for p in operation.get("parameters", [])}
        for path, operations in searched.client.app.openapi()["paths"].items()
        for method, operation in operations.items()
        # Every door of search reads a dataset but its probes; its GET reads which from the query it hands on whole.
        if path not in {"/livez", "/readyz"}
    }

    assert published.keys() == {(param.values[0], param.values[1]) for param in DOORS}
    assert all("at" in parameters for parameters in published.values())


@pytest.mark.parametrize(("method", "path", "params", "form"), DOORS)
def test_every_door_taking_at_hands_it_to_the_dataset_it_reads(
    searched: Searched, method: str, path: str, params: dict[str, Any], form: dict[str, Any] | None
) -> None:
    refused = searched.client.request(method, path, params={**params, "dataset": DATASET, "at": ["documents@0"]}, data=form)

    assert refused.status_code == 422, refused.text
    assert "documents@0" in refused.text
