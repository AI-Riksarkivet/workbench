"""A dataset page learns that a table it reads has a newer version, and reads at that version once it asks to.

Driven through the real viewer app over HTTP on real pylance tables (`GET /api/datasets/{id}/versions`, the dataset's
facts, a plain table's rows at a version), the registry's clock injected where time matters:

- after a table is written again, the dataset's facts, which the page's Refresh reads, answer its newer version at once,
  with no wait on any interval the viewer holds a caller's open for, and so does the versions door, its commit time in
  UTC; a read naming the version the page opened at still reads that version, and one naming the newer version reads
  the new rows;
- a table that cannot be read any more (dropped through the catalog, or its directory removed) is named, with why, by
  the check, and fails neither the facts nor the other tables' versions;
- a read pinned at the version a page opened at answers what that version holds: an index made since is no search there;
- a check that passes its deadline answers the tables it asked about and names the rest;
- an ask while the same caller's check is under way, past how long it waits, is a 503 with Retry-After;
- a check is no read: a caller who only polls it lets their sessions go after the idle interval, and is then answered
  that they hold nothing, with nothing opened for them.
"""

from __future__ import annotations

import asyncio
import shutil
import threading
from collections.abc import Iterator, Mapping
from datetime import datetime, timedelta
from pathlib import Path

import httpx
import lance
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient
from lance_namespace import DropTableRequest
from pydantic import BaseModel, ConfigDict

from tests.arrow_answer import read_table
from tests.media_catalog import lakehouse_dir, namespace_client, write_table
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app, create_viewer_state
from workbench.lancekit import registry


DATASET = "/api/datasets/lake~wh$ns"
ROWS = f"{DATASET}/tables/chunks/rows"


class Clock:
    """The registry's clock, which a test moves."""

    def __init__(self) -> None:
        self.now = 1_000.0

    def __call__(self) -> float:
        return self.now


def _viewer(settings: Mapping[str, object], clock: Clock) -> TestClient:
    validated = ViewerSettings.model_validate(settings)
    state = create_viewer_state(validated)
    state.registry = registry.DatasetRegistry(validated, clock=clock)
    return TestClient(create_viewer_app(validated, state))


class TwoTables(BaseModel):
    """The viewer over a lakehouse of two tables, the registry's clock, and the ``documents`` table's location."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    client: TestClient
    clock: Clock
    root: Path
    documents: str


@pytest.fixture
def two_tables(tmp_path: Path) -> Iterator[TwoTables]:
    write_table(tmp_path, ["wh", "ns", "chunks"], pa.table({"doc_id": ["a"]}))
    documents = write_table(tmp_path, ["wh", "ns", "documents"], pa.table({"doc_id": ["a"]}))
    clock = Clock()
    with _viewer(lakehouse_dir(str(tmp_path)), clock) as client:
        yield TwoTables(client=client, clock=clock, root=tmp_path, documents=documents.uri)


def test_a_table_written_again_is_answered_at_its_newer_version_and_read_at_either(tmp_path: Path) -> None:
    table = write_table(tmp_path, ["wh", "ns", "chunks"], pa.table({"doc_id": ["a"]}))
    clock = Clock()
    with _viewer(lakehouse_dir(str(tmp_path)), clock) as client:
        opened = client.get(DATASET).json()["tables"]["chunks"]["version"]
        before = client.get(f"{DATASET}/versions")
        lance.write_dataset(pa.table({"doc_id": ["b"]}), table.uri, mode="append")
        # The facts first, as a replica that answered no check since the write answers them, past the moment a page
        # open's facts and descriptor share one check in.
        clock.now += registry.VERSIONS_FRESH_S + 1
        refreshed = client.get(DATASET).json()["tables"]["chunks"]
        after = client.get(f"{DATASET}/versions")
        at_opened = client.get(ROWS, params={"version": opened})
        at_newer = client.get(ROWS, params={"version": opened + 1})

    assert before.status_code == 200, before.text
    assert before.headers["cache-control"] == "no-store"
    assert before.json()["tables"]["chunks"]["version"] == opened
    assert datetime.fromisoformat(before.json()["tables"]["chunks"]["committed_at"]).utcoffset() == timedelta(0)
    assert (after.json()["tables"]["chunks"]["version"], after.json()["unchecked"], after.json()["held"]) == (opened + 1, {}, True)
    assert (refreshed["version"], refreshed["row_count"]) == (opened + 1, 2)
    assert read_table(at_opened).column("doc_id").to_pylist() == ["a"]
    assert read_table(at_newer).column("doc_id").to_pylist() == ["a", "b"]


@pytest.mark.parametrize(
    ("gone", "why"),
    [
        ("dropped through the catalog", "it is not there any more"),
        # A local store's "Not found: <path>/_versions" is wording a missing bucket shares, so it proves no absence
        # (`workbench.lancekit.absence`).
        ("its directory removed", registry.COULD_NOT_READ),
    ],
)
def test_a_table_that_cannot_be_read_is_named_and_fails_neither_the_facts_nor_the_other_tables(two_tables: TwoTables, gone: str, why: str) -> None:
    client = two_tables.client
    opened = client.get(DATASET)
    if gone == "dropped through the catalog":
        namespace_client(two_tables.root).drop_table(DropTableRequest(id=["wh", "ns", "documents"]))
    else:
        shutil.rmtree(two_tables.documents.removeprefix("file://"))
    # Past the moment a page open's facts and descriptor share one check in, so the facts ask again.
    two_tables.clock.now += registry.VERSIONS_FRESH_S + 1
    facts = client.get(DATASET)
    versions = client.get(f"{DATASET}/versions")

    assert opened.status_code == 200, opened.text
    assert facts.status_code == 200, facts.text
    assert versions.status_code == 200, versions.text
    assert (sorted(versions.json()["tables"]), versions.json()["unchecked"]) == (["chunks"], {"documents": why})


def test_a_check_past_its_deadline_answers_the_tables_it_asked_about_and_names_the_rest(two_tables: TwoTables, monkeypatch: pytest.MonkeyPatch) -> None:
    client, clock = two_tables.client, two_tables.clock
    client.get(DATASET)
    asked = registry.latest_of

    def asked_then_late(held: lance.LanceDataset) -> lance.LanceDataset:
        # The first table's ask takes the whole deadline.
        clock.now += registry.VERSIONS_DEADLINE_S
        return asked(held)

    monkeypatch.setattr(registry, "latest_of", asked_then_late)
    checked = client.get(f"{DATASET}/versions")

    assert checked.status_code == 200, checked.text
    assert (sorted(checked.json()["tables"]), checked.json()["unchecked"]) == (["chunks"], {"documents": registry.NOT_ASKED})


def test_an_ask_while_the_callers_check_is_under_way_past_its_wait_is_a_503_with_retry_after(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    write_table(tmp_path, ["wh", "ns", "chunks"], pa.table({"doc_id": ["a"]}))
    settings = ViewerSettings.model_validate(lakehouse_dir(str(tmp_path)))
    app = create_viewer_app(settings, create_viewer_state(settings))
    asked = registry.latest_of
    entered, release = threading.Event(), threading.Event()

    def held_by_the_store(held: lance.LanceDataset) -> lance.LanceDataset:
        entered.set()
        release.wait()
        return asked(held)

    async def two_asks() -> tuple[httpx.Response, httpx.Response]:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, raise_app_exceptions=False), base_url="http://viewer") as client:
            await client.get(DATASET)
            monkeypatch.setattr(registry, "latest_of", held_by_the_store)
            monkeypatch.setattr(registry, "VERSIONS_WAIT_S", 0.0)
            first = asyncio.create_task(client.get(f"{DATASET}/versions"))
            try:
                assert await asyncio.to_thread(entered.wait, 30)
                waiting = await client.get(f"{DATASET}/versions")
            finally:
                release.set()
            return await first, waiting

    first, waiting = asyncio.run(two_asks())

    assert (waiting.status_code, waiting.headers.get("retry-after")) == (503, str(registry.OUTAGE_RETRY_AFTER_S))
    assert first.status_code == 200, first.text


def test_a_check_is_no_read_so_a_caller_who_only_polls_it_lets_their_sessions_go(tmp_path: Path) -> None:
    write_table(tmp_path / "lake", ["wh", "ns", "chunks"], pa.table({"doc_id": ["a"]}))
    write_table(tmp_path / "archive", ["notes", "chunks"], pa.table({"doc_id": ["a"]}))
    sources = {
        "WORKBENCH_SOURCES": [
            {"kind": "rask", "name": "lake", "dir": str(tmp_path / "lake"), "identity": "none"},
            {"kind": "namespace", "name": "archive", "impl": "dir", "properties": {"root": str(tmp_path / "archive")}},
        ]
    }
    clock = Clock()
    with _viewer(sources, clock) as client:
        client.get(DATASET)
        clock.now += registry.SESSION_IDLE_S - 1
        polled = client.get(f"{DATASET}/versions")
        clock.now += 2
        # A read of another source sweeps the sessions unread for the idle interval.
        client.get("/api/datasets/archive~notes")
        after = client.get(f"{DATASET}/versions")

    assert (polled.status_code, polled.json()["held"], sorted(polled.json()["tables"])) == (200, True, ["chunks"])
    assert (after.status_code, after.json()) == (200, {"tables": {}, "unchecked": {}, "held": False})


def test_a_read_pinned_at_an_older_version_searches_only_where_that_version_holds_an_index(tmp_path: Path) -> None:
    table = write_table(tmp_path, ["wh", "ns", "chunks"], pa.table({"doc_id": ["salt in the harbour", "iron"]}))
    clock = Clock()
    with _viewer(lakehouse_dir(str(tmp_path)), clock) as client:
        opened = client.get(DATASET).json()["tables"]["chunks"]["version"]
        lance.dataset(table.uri).create_scalar_index("doc_id", "INVERTED")
        client.get(f"{DATASET}/versions")
        search = {"q": "salt", "column": "doc_id"}
        at_opened = client.get(ROWS, params={**search, "version": opened})
        at_indexed = client.get(ROWS, params={**search, "version": opened + 1})

    assert at_opened.status_code == 400
    assert at_opened.json()["detail"] == "text search needs a full-text index, and this table has none on that column"
    assert read_table(at_indexed).column("doc_id").to_pylist() == ["salt in the harbour"]
