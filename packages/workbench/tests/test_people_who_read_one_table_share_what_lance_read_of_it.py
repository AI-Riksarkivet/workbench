"""What Lance read of a table for one person serves the next, who is asked about and signs as themselves (ADR 0051).

One Lance session a source is shared by everyone who reads it, and every person opens every table on their own token and
key. So a second person's first search costs the store no more than the first person's next one; and the catalog's refusal of
a person is met by their next read whatever is held for others, in the caches or among the kept answers. Driven through the
viewer's and search's doors, over a catalog that vends each person a key of their own and a store that tells keys apart
(`tests.vending_catalog`), and over the stand-in lakehouse, whose every call can be held (`tests.stand_in_lakehouse`).
"""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Generator, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from typing import Annotated, Any

import lance
import pyarrow as pa
import pytest
from fastapi import Header
from fastapi.testclient import TestClient
from lance_namespace import DropTableRequest
from pydantic import BaseModel, ConfigDict, Field

from search.api import security as search_security
from tests.arrow_answer import read_table
from tests.media_catalog import lakehouse_rest, namespace_client, write_table
from tests.media_services import Clock, read_as
from tests.openbao import WorkbenchStore
from tests.stand_in_lakehouse import StandInLakehouse, stand_in_lakehouse
from tests.vending_catalog import KeyedStore, VendingCatalog, keyed_store, vend
from viewer.api import security as viewer_security
from viewer.core.config import ViewerSettings, get_viewer_settings
from viewer.main import create_viewer_app
from workbench.governed.token_exchange import LakehouseCaller, ServiceToken
from workbench.lancekit.catalog import CALL_TIMEOUT_S
from workbench.lancekit.registry import EXPIRY_MARGIN_S


DATASET = "lake~wh$ns"
SEARCH = {"dataset": DATASET, "mode": "fts", "n": "5"}
DESCRIBED = {
    "identity": {"key_fields": ["doc_id"], "doc_key": "doc_id"},
    "document": {"table": "chunks", "media_blob": "media", "mime": "mime"},
    "search": {"row_table": "chunks", "fts": {"table": "chunks", "column": "text"}},
}
WORDS = ["salt", "iron", "harbour", "quay", "rope"]


def _chunks() -> pa.Table:
    count = 2_000
    schema = pa.schema(
        [pa.field("doc_id", pa.string()), pa.field("text", pa.string()), lance.blob_field("media"), pa.field("mime", pa.string())],
        metadata={b"lance_media.descriptor": json.dumps(DESCRIBED).encode()},
    )
    return pa.table(
        {
            "doc_id": [f"d{n}" for n in range(count)],
            "text": [f"{WORDS[n % 5]} {WORDS[n % 3]} w{n}" for n in range(count)],
            "media": lance.blob_array([b"\x00\x01"] * count),
            "mime": ["audio/wav"] * count,
        },
        schema=schema,
    )


class People(BaseModel):
    """The viewer and search over one source, asked as whom each request's ``x-person`` names, on the token they hold now."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    viewer: TestClient
    search: TestClient
    clock: Clock
    tokens: dict[str, str] = Field(default_factory=dict)

    def caller(self, x_person: Annotated[str, Header()]) -> LakehouseCaller:
        return LakehouseCaller(subject=f"keycloak~{x_person}", token=lambda: self.tokens.get(x_person, x_person))

    def searches(self, person: str, words: str = "salt", **params: str) -> Any:
        return self.search.get("/api/search", params={**SEARCH, "q": words, **params}, headers={"x-person": person})

    def rows(self, person: str) -> Any:
        return self.viewer.get(f"/api/datasets/{DATASET}/tables/chunks/rows", headers={"x-person": person})

    def row(self, person: str) -> Any:
        return self.viewer.get("/api/row", params={"dataset": DATASET, "key": "d1"}, headers={"x-person": person})


@contextmanager
def _people(uri: str, **env: object) -> Generator[People]:
    clock = Clock()
    nobody = LakehouseCaller(subject="nobody")
    with read_as(nobody, {**lakehouse_rest(uri), **env}, clock) as (viewer, search):
        people = People(viewer=viewer, search=search, clock=clock)
        viewer.app.dependency_overrides[viewer_security._deps.lakehouse_caller] = people.caller
        search.app.dependency_overrides[search_security._deps.lakehouse_caller] = people.caller
        yield people


def _found(answer: Any) -> list[str]:
    assert answer.status_code == 200, answer.text
    return read_table(answer).column("doc_id").to_pylist()


class Vending(BaseModel):
    model_config = ConfigDict(arbitrary_types_allowed=True)

    store: KeyedStore
    catalog: VendingCatalog

    def asked_by(self, read: Any) -> tuple[Any, list[str | None]]:
        """What ``read`` answers, and the key each request it made of the store was signed with."""
        before = len(self.store.keys)
        return read(), self.store.keys[before:]


@pytest.fixture
def vending() -> Iterator[Vending]:
    with keyed_store({"KEY-ADA", "KEY-BO"}, _chunks(), indexed="text") as (store, location):
        catalog = VendingCatalog(location, {"ada": vend(store.url, "KEY-ADA"), "bo": vend(store.url, "KEY-BO")})
        try:
            yield Vending(store=store, catalog=catalog)
        finally:
            catalog.close()


#: No answer is kept, so every search is Lance's own.
NONE_KEPT = {"WORKBENCH_ANSWER_BYTES": 0}


def test_a_second_persons_first_search_costs_the_store_no_more_than_the_first_persons_next(vending: Vending) -> None:
    with _people(vending.catalog.url, **NONE_KEPT) as people:
        first, cold = vending.asked_by(lambda: _found(people.searches("ada")))
        again, repeat = vending.asked_by(lambda: _found(people.searches("ada")))
        other, others = vending.asked_by(lambda: _found(people.searches("bo")))

    assert first == again == other != []
    assert len(others) <= len(repeat) < len(cold)
    assert (set(cold), set(repeat), set(others)) <= ({"KEY-ADA"}, {"KEY-ADA"}, {"KEY-BO"})


def test_a_persons_first_reads_are_signed_with_their_own_key_beside_everything_held_for_another(vending: Vending) -> None:
    with _people(vending.catalog.url, **NONE_KEPT) as people:
        _found(people.searches("ada"))
        # A word nobody searched for, so its postings are read now.
        found, keys = vending.asked_by(lambda: _found(people.searches("bo", "w77")))
        vending.store.admitted.discard("KEY-ADA")
        after = [_found(people.searches("bo", "w78")), _found(people.rows("bo"))]

    assert (found, set(keys)) == (["d77"], {"KEY-BO"})
    assert (after[0], len(after[1]) > 0) == (["d78"], True)


@pytest.mark.parametrize("env", [pytest.param({}, id="among the kept answers"), pytest.param(NONE_KEPT, id="in Lance's caches")])
def test_a_person_the_catalog_refuses_is_refused_at_their_next_read_though_all_of_it_is_held_for_others(vending: Vending, env: dict[str, object]) -> None:
    with _people(vending.catalog.url, **env) as people:
        for person in ("ada", "bo"):
            before = [_found(read(person)) for read in (people.searches, people.rows, people.row)]
        vending.catalog.answers["bo"] = "refuse"
        refused, asked = vending.asked_by(lambda: [read("bo").status_code for read in (people.searches, people.rows, people.row)])
        still = [_found(read("ada")) for read in (people.searches, people.rows, people.row)]

    assert refused == [403, 403, 403]
    # Each read asked for the table's latest version meanwhile, on the key the person still holds, and told them none of it.
    assert set(asked) <= {"KEY-BO"}
    assert still == before


def test_a_person_who_may_see_a_table_and_not_read_it_is_refused_though_all_of_it_is_held_for_others(vending: Vending) -> None:
    """The catalog answers them a table's description with no credential, unless one is asked for by name; and with none an
    open would be read from what is held for others, where no store is asked."""
    vending.catalog.answers["cy"] = "describe"
    with _people(vending.catalog.url, **NONE_KEPT) as people:
        for read in (people.searches, people.rows, people.row):
            _found(read("ada"))
        refused, asked = vending.asked_by(lambda: [read("cy").status_code for read in (people.searches, people.rows, people.row)])

    assert (refused, asked) == ([403, 403, 403], [])


@contextmanager
def _signing(uri: str, store: WorkbenchStore, work: Path) -> Generator[Any]:
    """A person's ask for signed links of a dataset's cells (``items``), at a viewer that signs in ``store``."""
    settings = ViewerSettings.model_validate({**lakehouse_rest(uri), **store.settings(work, "viewer"), "VIEWER_MEDIA_LINK_TRANSIT": store.transit})
    app = create_viewer_app(settings)
    app.dependency_overrides[get_viewer_settings] = lambda: settings
    own_token = work / "own-token"
    own_token.write_text("viewer\n")
    app.state.service_token = ServiceToken(path=own_token)
    with TestClient(app) as viewer:
        app.dependency_overrides[viewer_security._deps.lakehouse_caller] = People(viewer=viewer, search=viewer, clock=Clock()).caller

        def signed(person: str, documents: list[str]) -> list[bool]:
            items = [{"role": "media", "doc_id": document} for document in documents]
            answer = viewer.post("/api/signed-media", json={"dataset": DATASET, "items": items}, headers={"x-person": person})
            return [link.get("url") is not None for link in answer.json()["urls"]]

        yield signed


def test_a_cell_is_signed_for_nobody_the_catalog_refuses_though_it_is_held_for_others(vending: Vending, tmp_path: Path, secret_store: WorkbenchStore) -> None:
    vending.catalog.answers["viewer"] = vend(vending.store.url, "KEY-ADA")
    with _signing(vending.catalog.url, secret_store, tmp_path) as signed:
        before = [signed(person, ["d1"]) for person in ("ada", "bo")]
        vending.catalog.answers.update({"bo": "refuse", "cy": "describe"})
        after = {person: signed(person, ["d1"]) for person in ("ada", "bo", "cy")}

    assert (before, after) == ([[True], [True]], {"ada": [True], "bo": [False], "cy": [False]})


def test_a_person_whose_key_and_token_both_ran_out_reads_on_the_new_ones_beside_what_is_held(vending: Vending) -> None:
    in_a_while = str(int((time.time() + EXPIRY_MARGIN_S + 60) * 1000))
    vending.catalog.answers["ada-1"] = vend(vending.store.url, "KEY-ADA", expires_at_millis=in_a_while)
    with _people(vending.catalog.url, **NONE_KEPT) as people:
        people.tokens["ada"] = "ada-1"
        first = _found(people.searches("ada", "w5"))
        _found(people.searches("bo", "w6"))
        people.clock.now += 61
        people.tokens["ada"] = "ada-2"
        vending.catalog.answers.update({"ada-1": "refuse", "ada-2": vend(vending.store.url, "KEY-ADA-2")})
        vending.store.admitted.add("KEY-ADA-2")
        vending.store.admitted.discard("KEY-ADA")
        after, keys = vending.asked_by(lambda: _found(people.searches("ada", "w7")))

    assert (first, after, set(keys)) == (["d5"], ["d7"], {"KEY-ADA-2"})


def test_people_who_search_a_table_nobody_read_at_once_read_its_index_once(vending: Vending) -> None:
    def index_files() -> list[str]:
        return sorted(path for path in vending.store.paths if "/_indices/" in path)

    with _people(vending.catalog.url, **NONE_KEPT) as people:
        alone = _found(people.searches("ada"))
    once = index_files()
    vending.store.paths.clear()
    several = [f"p{n}" for n in range(6)]
    vending.catalog.answers.update({person: vend(vending.store.url, "KEY-BO") for person in several})
    with _people(vending.catalog.url, **NONE_KEPT) as people, ThreadPoolExecutor(max_workers=len(several)) as pool:
        # Each asks for another number of rows, so that no search is answered by another's.
        together = [_found(answer) for answer in pool.map(lambda n: people.searches(several[n], n=str(5 + n)), range(len(several)))]

    assert ([len(found) for found in together], len(alone)) == ([5 + n for n in range(len(several))], 5)
    assert index_files() == once != []


class Lakehouse(BaseModel):
    """People over the stand-in lakehouse, whose dataset is described by its rows and names two tables more."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    people: People
    catalog: StandInLakehouse
    root: Path


TABLES = ("chunks", "documents", "frames")


def _write(root: Path, text: str) -> None:
    described = {
        "identity": {"key_fields": ["doc_id"], "doc_key": "doc_id"},
        "document": {"table": "documents", "media_blob": "media"},
        "display": {"title": ["title"]},
        "searches": [
            {
                "name": "chunks",
                "row_table": "chunks",
                "fts": {"table": "chunks", "column": "text"},
                "vectors": {"scene": {"table": "frames", "column": "vec", "dim": 2, "query_encoder": "text"}},
            }
        ],
    }
    rows = write_table(root, ["wh", "ns", "chunks"], pa.table({"doc_id": ["d1"], "text": [text]}), descriptor=described)
    rows.create_scalar_index("text", "INVERTED")
    schema = pa.schema([pa.field("doc_id", pa.string()), pa.field("title", pa.string()), lance.blob_field("media")])
    write_table(root, ["wh", "ns", "documents"], pa.table({"doc_id": ["d1"], "title": [text], "media": lance.blob_array([b"\x00"])}, schema=schema))
    write_table(root, ["wh", "ns", "frames"], pa.table({"doc_id": ["d1"], "vec": pa.array([[0.0, 1.0]], pa.list_(pa.float32(), 2))}))


@pytest.fixture
def lakehouse(tmp_path: Path) -> Iterator[Lakehouse]:
    _write(tmp_path, "salt")
    with stand_in_lakehouse(tmp_path) as catalog, _people(catalog.url, **NONE_KEPT) as people:
        try:
            yield Lakehouse(people=people, catalog=catalog, root=tmp_path)
        finally:
            if catalog.hold_calls is not None:
                catalog.hold_calls.set()


def _asks_in_rounds(catalog: StandInLakehouse, read: Any, rounds: list[int]) -> tuple[Any, list[int]]:
    """What ``read`` answers, each call it makes of the catalog held until as many wait as ``rounds`` names next; and how many
    waited when each round was let go."""
    waited = []
    catalog.hold_calls = threading.Event()
    with ThreadPoolExecutor(max_workers=1) as pool:
        answer = pool.submit(read)
        for asked in rounds:
            with catalog.held_changed:
                catalog.held_changed.wait_for(lambda asked=asked: catalog.held_now >= asked, timeout=10)
                waited.append(catalog.held_now)
            met, catalog.hold_calls = catalog.hold_calls, threading.Event()
            met.set()
            with catalog.held_changed:
                catalog.held_changed.wait_for(lambda: catalog.held_now < waited[-1], timeout=10)
        last, catalog.hold_calls = catalog.hold_calls, None
        last.set()
        return answer.result(timeout=60), waited


def test_a_first_search_asks_the_catalog_three_questions_in_a_row_and_a_later_one_asks_one(lakehouse: Lakehouse) -> None:
    """The first: what the dataset holds; each table, with a credential; each table's latest version. A later one: whether
    each table is still the one held, and its latest version, all at once."""
    people, catalog = lakehouse.people, lakehouse.catalog
    calls = len(catalog.bearers)

    first, asked_first = _asks_in_rounds(catalog, lambda: people.searches("ada"), [1, len(TABLES), len(TABLES)])
    after_first = len(catalog.bearers)
    later, asked_later = _asks_in_rounds(catalog, lambda: people.searches("ada"), [2 * len(TABLES)])

    assert (_found(first), _found(later)) == (["d1"], ["d1"])
    assert (asked_first, asked_later) == ([1, len(TABLES), len(TABLES)], [2 * len(TABLES)])
    assert (after_first - calls, len(catalog.bearers) - after_first) == (sum(asked_first), sum(asked_later))


def test_a_table_made_again_under_its_name_and_version_numbers_is_read_anew_by_everyone_who_read_the_old(lakehouse: Lakehouse) -> None:
    people = lakehouse.people
    old = [_found(people.searches(person)) for person in ("ada", "bo")]
    for table in TABLES:
        namespace_client(lakehouse.root).drop_table(DropTableRequest(id=["wh", "ns", table]))
    _write(lakehouse.root, "iron")

    new = [[_found(people.searches(person, word)) for word in ("salt", "iron")] for person in ("ada", "bo")]

    assert (old, new) == ([["d1"], ["d1"]], [[[], ["d1"]]] * 2)


def test_a_person_whose_open_waits_on_the_catalog_holds_nobody_else(lakehouse: Lakehouse) -> None:
    people, catalog = lakehouse.people, lakehouse.catalog
    _found(people.searches("bo"))
    catalog.held_bearers = {"ada"}
    catalog.hold_listings = held = threading.Event()
    with ThreadPoolExecutor(max_workers=1) as pool:
        waiting = pool.submit(people.searches, "ada")
        try:
            with catalog.held_changed:
                assert catalog.held_changed.wait_for(lambda: catalog.held_now == 1, timeout=10)
            meanwhile = [_found(people.searches(person)) for person in ("bo", "cy")]
            still_waiting = not waiting.done()
        finally:
            held.set()
        assert _found(waiting.result(timeout=CALL_TIMEOUT_S)) == ["d1"]

    assert (meanwhile, still_waiting) == ([["d1"], ["d1"]], True)


def test_a_page_of_pictures_is_signed_for_two_questions_of_the_catalog_however_many_they_are(tmp_path: Path, secret_store: WorkbenchStore) -> None:
    """Whether the pictures' table is still the one held, and its latest version."""
    count = 24
    schema = pa.schema([pa.field("doc_id", pa.string()), pa.field("text", pa.string()), lance.blob_field("media"), pa.field("mime", pa.string())])
    documents = [f"d{n}" for n in range(count)]
    media = lance.blob_array([b"\x00\x01"] * count)
    rows = pa.table({"doc_id": documents, "text": documents, "media": media, "mime": ["audio/wav"] * count}, schema=schema)
    write_table(tmp_path / "lake", ["wh", "ns", "chunks"], rows, descriptor=DESCRIBED)
    with stand_in_lakehouse(tmp_path / "lake") as catalog, _signing(catalog.url, secret_store, tmp_path) as signed:
        first = signed("ada", documents)
        calls = len(catalog.bearers)
        again = signed("ada", documents)
        asked = len(catalog.bearers) - calls

    assert (first, again, asked) == ([True] * count, [True] * count, 2)
