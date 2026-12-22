"""A dataset page learns that a table it reads has a newer version, and reads at that version once it asks to.

Driven through the real viewer app over HTTP on real pylance tables (`GET /api/datasets/{id}/versions`, the dataset's
facts, a plain table's rows at a version), the registry's clock injected where time matters, and on a lakehouse whose
catalog counts and holds its calls (the stand-in lakehouse over pylance's own REST doors, `tests.stand_in_lakehouse`):

- a page's open of a dataset the caller holds asks the catalog nothing: its facts answer the versions the caller's open
  holds (seen live: fourteen catalog calls one after another, up to 1.2 s, on every open of a seven-table lakehouse
  dataset);
- after a table is written again, the dataset's facts asked for the latest (`?latest=true`, the page's Refresh) answer
  its newer version at once, with no wait on any interval the viewer holds a caller's open for, and so does the
  versions door, its commit time in UTC; a read naming the version the page opened at still reads that version, and one
  naming the newer version reads the new rows;
- a dataset's first open and the versions door each ask the tables together, :data:`registry.VERSIONS_FAN_OUT` at once;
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
from collections.abc import Callable, Iterator, Mapping
from concurrent.futures import Future, ThreadPoolExecutor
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
from tests.media_catalog import lakehouse_dir, lakehouse_rest, namespace_client, write_table
from tests.stand_in_lakehouse import StandInLakehouse, stand_in_lakehouse
from viewer.api import security
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app, create_viewer_state
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit import registry


DATASET = "/api/datasets/lake~wh$ns"
ROWS = f"{DATASET}/tables/chunks/rows"


class Clock:
    """The registry's clock, which a test moves."""

    def __init__(self) -> None:
        self.now = 1_000.0

    def __call__(self) -> float:
        return self.now


def _written(table: Mapping[str, object]) -> str:
    """A table's version as a read names it, from its facts or the versions door."""
    return f"{table['version']}@{table['committed_at']}"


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


class Lakehouse(BaseModel):
    """The viewer over the stand-in lakehouse holding :data:`registry.VERSIONS_FAN_OUT` tables, the catalog, and the
    registry's clock."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    client: TestClient
    lakehouse: StandInLakehouse
    clock: Clock


@pytest.fixture
def lakehouse(tmp_path: Path) -> Iterator[Lakehouse]:
    for at in range(registry.VERSIONS_FAN_OUT):
        write_table(tmp_path, ["wh", "ns", f"table_{at}"], pa.table({"doc_id": ["a"]}))
    clock = Clock()
    with stand_in_lakehouse(tmp_path) as catalog:
        settings = ViewerSettings.model_validate(lakehouse_rest(catalog.url))
        state = create_viewer_state(settings)
        state.registry = registry.DatasetRegistry(settings, clock=clock)
        app = create_viewer_app(settings, state)
        app.dependency_overrides[security._deps.lakehouse_caller] = lambda: LakehouseCaller(subject="keycloak~ada", token=lambda: "ada")
        try:
            with TestClient(app) as client:
                yield Lakehouse(client=client, lakehouse=catalog, clock=clock)
        finally:
            if catalog.hold_describes is not None:
                catalog.hold_describes.set()


def test_a_held_datasets_facts_ask_the_catalog_nothing(lakehouse: Lakehouse) -> None:
    client, catalog = lakehouse.client, lakehouse.lakehouse
    opened = client.get(DATASET)
    # Past the moment a check is answered again without asking.
    lakehouse.clock.now += registry.VERSIONS_FRESH_S + 1
    asked_before = len(catalog.bearers)
    again = client.get(DATASET)

    assert opened.status_code == 200, opened.text
    assert again.json() == opened.json()
    assert len(catalog.bearers) - asked_before == 0


@pytest.mark.parametrize("door", [pytest.param(DATASET, id="a-first-open"), pytest.param(f"{DATASET}/versions", id="the-versions-door")])
def test_a_datasets_tables_are_asked_together(lakehouse: Lakehouse, door: str) -> None:
    client, catalog = lakehouse.client, lakehouse.lakehouse
    if door != DATASET:
        client.get(DATASET)
    catalog.hold_describes = release = threading.Event()
    with ThreadPoolExecutor(max_workers=1) as asking:
        checked = asking.submit(client.get, door)
        try:
            with catalog.held_changed:
                together = catalog.held_changed.wait_for(lambda: catalog.held_now == registry.VERSIONS_FAN_OUT, timeout=30)
        finally:
            release.set()
        answer = checked.result(timeout=60)

    assert together, f"{catalog.held_most} of {registry.VERSIONS_FAN_OUT} tables were asked at once"
    assert answer.status_code == 200, answer.text
    assert sorted(answer.json()["tables"]) == [f"table_{at}" for at in range(registry.VERSIONS_FAN_OUT)]
    assert not answer.json().get("unchecked")


def test_a_table_written_again_is_answered_at_its_newer_version_when_asked_for_the_latest_and_read_at_either(tmp_path: Path) -> None:
    table = write_table(tmp_path, ["wh", "ns", "chunks"], pa.table({"doc_id": ["a"]}))
    clock = Clock()
    with _viewer(lakehouse_dir(str(tmp_path)), clock) as client:
        opened = client.get(DATASET).json()["tables"]["chunks"]["version"]
        before = client.get(f"{DATASET}/versions")
        lance.write_dataset(pa.table({"doc_id": ["b"]}), table.uri, mode="append")
        # Past the moment a check is answered again without asking, as a replica that answered none since the write.
        clock.now += registry.VERSIONS_FRESH_S + 1
        held = client.get(DATASET).json()["tables"]["chunks"]
        refreshed = client.get(DATASET, params={"latest": "true"}).json()["tables"]["chunks"]
        after = client.get(f"{DATASET}/versions")
        at_opened = client.get(ROWS, params={"version": _written(held)})
        at_newer = client.get(ROWS, params={"version": _written(refreshed)})

    assert before.status_code == 200, before.text
    assert before.headers["cache-control"] == "no-store"
    assert before.json()["tables"]["chunks"]["version"] == opened
    assert datetime.fromisoformat(before.json()["tables"]["chunks"]["committed_at"]).utcoffset() == timedelta(0)
    assert (after.json()["tables"]["chunks"]["version"], after.json()["unchecked"], after.json()["held"]) == (opened + 1, {}, True)
    assert (held["version"], held["row_count"]) == (opened, 1)
    assert (refreshed["version"], refreshed["row_count"]) == (opened + 1, 2)
    assert read_table(at_opened).column("doc_id").to_pylist() == ["a"]
    assert read_table(at_newer).column("doc_id").to_pylist() == ["a", "b"]


@pytest.mark.parametrize(
    "gone",
    ["dropped through the catalog", "its directory removed"],
)
def test_a_table_that_cannot_be_read_is_named_and_fails_neither_the_facts_nor_the_other_tables(two_tables: TwoTables, gone: str) -> None:
    client = two_tables.client
    opened = client.get(DATASET)
    # The page's first check after it opens, which holds an open of each table.
    client.get(f"{DATASET}/versions")
    if gone == "dropped through the catalog":
        namespace_client(two_tables.root).drop_table(DropTableRequest(id=["wh", "ns", "documents"]))
    else:
        shutil.rmtree(two_tables.documents.removeprefix("file://"))
    # Past the moment a Refresh's facts and descriptor share one check in, so the facts ask again.
    two_tables.clock.now += registry.VERSIONS_FRESH_S + 1
    facts = client.get(DATASET, params={"latest": "true"})
    versions = client.get(f"{DATASET}/versions")

    assert opened.status_code == 200, opened.text
    assert facts.status_code == 200, facts.text
    assert versions.status_code == 200, versions.text
    assert (sorted(versions.json()["tables"]), versions.json()["unchecked"]) == (["chunks"], {"documents": "it is not there any more"})


def test_a_check_past_its_deadline_answers_the_tables_it_asked_about_and_names_the_rest(two_tables: TwoTables, monkeypatch: pytest.MonkeyPatch) -> None:
    client, clock = two_tables.client, two_tables.clock
    client.get(DATASET)
    # The page's first check after it opens, which holds an open of each table.
    client.get(f"{DATASET}/versions")
    asks = registry._VERSION_ASKS

    class StartsLate:
        """The check's threads, on which the second ask starts once the first has answered and the deadline has passed
        (as on a pool busy with other checks)."""

        submitted = 0
        first_answered = threading.Event()

        def submit[T](self, ask: Callable[[], T]) -> Future[T]:
            self.submitted += 1
            first = self.submitted == 1

            def started() -> T:
                if first:
                    try:
                        return ask()
                    finally:
                        self.first_answered.set()
                self.first_answered.wait()
                clock.now += registry.VERSIONS_DEADLINE_S
                return ask()

            return asks.submit(started)

    monkeypatch.setattr(registry, "_VERSION_ASKS", StartsLate())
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
            # The page's first check after it opens, which holds an open of each table.
            await client.get(f"{DATASET}/versions")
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
        opened = client.get(DATASET).json()["tables"]["chunks"]
        lance.dataset(table.uri).create_scalar_index("doc_id", "INVERTED")
        indexed = client.get(f"{DATASET}/versions").json()["tables"]["chunks"]
        search = {"q": "salt", "column": "doc_id"}
        at_opened = client.get(ROWS, params={**search, "version": _written(opened)})
        at_indexed = client.get(ROWS, params={**search, "version": _written(indexed)})

    assert at_opened.status_code == 400
    assert at_opened.json()["detail"] == "text search needs a full-text index, and this table has none on that column"
    assert read_table(at_indexed).column("doc_id").to_pylist() == ["salt in the harbour"]


@pytest.mark.parametrize("versions", [pytest.param(1, id="as many versions"), pytest.param(3, id="more versions")])
def test_a_plain_table_made_again_in_place_is_never_read_for_the_one_a_page_opened(tmp_path: Path, versions: int) -> None:
    location = tmp_path / "scans.lance"
    lance.write_dataset(pa.table({"doc_id": ["old"]}), str(location))
    settings = {"WORKBENCH_SOURCES": [{"kind": "tables", "name": "scans", "uri": str(tmp_path)}]}
    clock, dataset = Clock(), "/api/datasets/scans~"
    rows = f"{dataset}/tables/scans/rows"
    with _viewer(settings, clock) as client:
        opened = client.get(dataset).json()["tables"]["scans"]
        page = client.get(rows, params={"version": _written(opened)})
        shutil.rmtree(location)
        for at in range(versions):
            lance.write_dataset(pa.table({"doc_id": [f"new{at}"]}), str(location), mode="append" if at else "create")
        gone = [client.get(f"{rows}{row}", params={"version": _written(opened)}) for row in ("", "/0")]
        clock.now += registry.VERSIONS_FRESH_S + 1
        latest = client.get(dataset, params={"latest": "true"}).json()["tables"]["scans"]
        again = client.get(rows, params={"version": _written(latest)})

    assert read_table(page).column("doc_id").to_pylist() == ["old"]
    assert [(answer.status_code, answer.json().get("type")) for answer in gone] == [(410, "about:blank#version-gone")] * 2, gone[0].text
    assert (latest["version"], latest["row_count"]) == (versions, versions)
    assert sorted(read_table(again).column("doc_id").to_pylist()) == [f"new{at}" for at in range(versions)]
