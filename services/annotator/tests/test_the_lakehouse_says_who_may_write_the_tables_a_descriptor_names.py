"""Who may set a descriptor on a lakehouse read as the person is the lakehouse's to say, asked as that person.

`annotator.api.v1.endpoints.descriptors.require_write` asks the catalog's own door for each table a descriptor names
(``POST /management/v1/table/{id}/access/my-permissions``, `docs/rask/catalog-openapi.json`), on the person's own token,
the id written with the catalog's delimiter, and lets a save through only when every table answers ``can_write_data``.
The lakehouse is a third party, answered by a strict respx router: every call is routed and every route is asked.
"""

from __future__ import annotations

import threading
from collections.abc import AsyncGenerator, Callable, Iterator
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import lance
import lance.namespace
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from lance_namespace import DescribeTableRequest, DescribeTableResponse, ListTablesRequest, ListTablesResponse, TableNotFoundError
from pydantic import SecretStr

from annotator.api import security
from annotator.api.security import authenticate, current_subject, get_authorizer
from annotator.api.v1.endpoints import descriptors
from annotator.api.v1.endpoints.descriptors import require_write, writable
from annotator.core.config import AnnotatorSettings, get_annotator_settings
from annotator.state.store import AnnotatorStore
from tests.films import write_films
from tests.postgres import StateDatabase
from tests.rask_doors import lakehouse_router
from workbench.exceptions import ForbiddenError, ServiceUnavailableError, register_handlers
from workbench.governed.identity import Caller
from workbench.governed.oidc import IDToken
from workbench.governed.principal import Principal
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit import registry
from workbench.media.state import AppState
from workbench.sources import RaskSource


CATALOG = "http://lakehouse.test:2333"
LAKEHOUSE = RaskSource(name="lake", uri=CATALOG)
TABLES = {"chunks": ["acme", "films", "chunks"], "documents": ["acme", "films", "documents"]}
PERSON = LakehouseCaller(subject="dex~olga", token=lambda: "olgas-own-token", admitted=frozenset({"lake"}))


def _door(table: str) -> str:
    return f"{CATALOG}/management/v1/table/acme%24films%24{table}/access/my-permissions"


def _may(write: bool) -> httpx.Response:
    return httpx.Response(200, json={"object": "table:x", "subject": "dex~olga", "permissions": {"can_get_metadata": True, "can_write_data": write}})


@pytest.mark.parametrize(
    "answer",
    [
        pytest.param(httpx.Response(403), id="not-described-to-them"),
    ],
)
@pytest.mark.asyncio
async def test_a_table_the_person_may_not_write_refuses_the_save_naming_it(answer: httpx.Response) -> None:
    with lakehouse_router(assert_all_called=True) as lakehouse:
        lakehouse.post(_door("chunks"), params={"delimiter": "$"}).mock(return_value=_may(True))
        lakehouse.post(_door("documents"), params={"delimiter": "$"}).mock(return_value=answer)

        with pytest.raises(ForbiddenError, match="^you may read documents but not write it"):
            await require_write(None, LAKEHOUSE, TABLES, PERSON, PERSON.subject)


@pytest.mark.parametrize(
    "failure",
    [pytest.param(httpx.ReadTimeout("no answer in time"), id="timeout"), pytest.param(httpx.Response(500), id="500")],
)
@pytest.mark.asyncio
async def test_a_lakehouse_that_does_not_answer_refuses_the_save_as_unavailable(failure: httpx.Response | Exception) -> None:
    with lakehouse_router(assert_all_called=False) as lakehouse:
        lakehouse.post(_door("chunks"), params={"delimiter": "$"}).mock(side_effect=[failure])

        with pytest.raises(ServiceUnavailableError):
            await require_write(None, LAKEHOUSE, TABLES, PERSON, PERSON.subject)


@pytest.mark.asyncio
async def test_the_tables_are_asked_about_together_and_each_answer_stays_its_own() -> None:
    # Each ask is answered only once every other has arrived, so asking one at a time breaks the barrier.
    tables = {name: ["acme", "films", name] for name in ("chunks", "documents", "topics", "frames")}
    arrived = threading.Barrier(len(tables), timeout=10)

    def answered(write: bool) -> Callable[[httpx.Request], httpx.Response]:
        def answer(request: httpx.Request) -> httpx.Response:
            arrived.wait()
            return _may(write)

        return answer

    with lakehouse_router(assert_all_called=True) as lakehouse:
        for name in tables:
            lakehouse.post(_door(name), params={"delimiter": "$"}).mock(side_effect=answered(name != "topics"))

        may = await writable(None, LAKEHOUSE, tables, PERSON, PERSON.subject)

    assert may.tables == {"chunks": True, "documents": True, "topics": False, "frames": True}


class _Hiding(lance.namespace.DirectoryNamespace):
    """A directory catalog that leaves the tables in ``hidden`` out of one caller's listing, as rask lists a caller only
    the tables they may describe, and answers them as not there (a hidden table and a dropped one look alike)."""

    def __init__(self, root: Path) -> None:
        super().__init__(root=str(root))
        self.hidden: set[str] = set()

    def list_tables(self, request: ListTablesRequest) -> ListTablesResponse:
        listed = super().list_tables(request)
        return listed.model_copy(update={"tables": [t for t in listed.tables if t not in self.hidden]})

    def describe_table(self, request: DescribeTableRequest) -> DescribeTableResponse:
        if (request.id or [""])[-1] in self.hidden:
            raise TableNotFoundError("Table not found")
        return super().describe_table(request)


class _Door:
    """The doors as one person after another calls them, each on their own view of the lakehouse."""

    def __init__(self, client: TestClient, who: list[LakehouseCaller], views: dict[str, _Hiding]) -> None:
        self.client, self._who, self.views = client, who, views

    def as_(self, subject: str) -> TestClient:
        self._who[0] = LakehouseCaller(subject=subject, token=lambda: f"{subject}-own-token", admitted=frozenset({"lake"}))
        return self.client


@pytest.fixture
def lakehouse_door(state_database: StateDatabase, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[_Door]:
    """The annotator's descriptor doors on a lakehouse read as the person: the dataset's tables are opened through a
    directory catalog standing in for the lakehouse's data, and the lakehouse's own door is the strict respx router."""
    write_films(tmp_path, ["acme", "films"])
    settings = AnnotatorSettings.model_validate(
        {
            **state_database.env(),
            "WORKBENCH_SOURCES": [{"kind": "rask", "name": "lake", "uri": CATALOG}],
            "WORKBENCH_OIDC_ENABLED": True,
            "WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED": False,
            "WORKBENCH_OIDC_ISSUER": "https://issuer.test",
            "WORKBENCH_OIDC_AUDIENCE": "workbench",
            "WORKBENCH_OIDC_IDP_ID": "dex",
            "WORKBENCH_DPOP_REQUIRED": False,
            "WORKBENCH_LAKEHOUSE_DELEGATION": "forward",
            "WORKBENCH_LAKEHOUSE_AUDIENCE": "lakehouse",
        }
    )
    views = {subject: _Hiding(tmp_path) for subject in (PERSON.subject, "dex~rex")}
    monkeypatch.setattr(registry, "connect_as", lambda source, caller: views[caller.subject])
    who = [PERSON]

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncGenerator[None]:
        app.state.resources = AppState(settings=settings)
        app.state.store = await AnnotatorStore.open(settings)
        yield
        app.state.resources.registry.close()
        await app.state.store.close()

    app = FastAPI(lifespan=lifespan)
    register_handlers(app)
    app.include_router(descriptors.router)
    app.dependency_overrides[current_subject] = lambda: who[0].subject
    app.dependency_overrides[authenticate] = lambda: Caller(
        principal=Principal.parse(who[0].subject),
        claims=IDToken.model_validate({"iss": "https://issuer.test", "sub": who[0].subject, "aud": "workbench", "exp": 1, "iat": 1}),
        access_token=SecretStr("token"),
    )
    app.dependency_overrides[security._deps.lakehouse_caller] = lambda: who[0]  # noqa: SLF001 - the one seam a person's lakehouse token is read through
    app.dependency_overrides[get_annotator_settings] = lambda: settings
    app.dependency_overrides[get_authorizer] = lambda: None
    with TestClient(app) as client:
        yield _Door(client, who, views)


def test_a_writer_of_the_tables_a_descriptor_names_saves_it_and_is_refused_one_naming_a_table_they_only_read(lakehouse_door: _Door) -> None:
    """olga writes documents and chunks and only reads chunk_frames: she may set a descriptor, the form is told which
    tables she may write, one naming the first two is kept, and one naming chunk_frames is refused naming it alone."""
    answers = {"search": "chunks", "search.key_fields": ["doc_id", "chunk_id"], "search.title": ["namn"], "scores": None}
    dataset = "lake~acme$films"
    with lakehouse_router(assert_all_called=False) as lakehouse:
        routes = [
            lakehouse.post(_door(table), params={"delimiter": "$"}).mock(return_value=_may(write))
            for table, write in (("documents", True), ("chunks", True), ("chunk_frames", False))
        ]

        olga = lakehouse_door.as_(PERSON.subject)
        standing = olga.get(f"/descriptors/{dataset}").json()
        naming = olga.put(f"/descriptors/{dataset}", json={"answers": answers})
        kept = olga.put(f"/descriptors/{dataset}", json={"answers": {**answers, "frames": None}})

    assert standing == {
        "record": None,
        "may_set": True,
        "refusal": None,
        "may_clear": False,
        "writable": {"chunk_frames": False, "chunks": True, "documents": True},
    }
    assert (naming.status_code, naming.json()["detail"]) == (
        403,
        "you may read chunk_frames but not write it, and only someone who may write every table a descriptor names may set it",
    )
    assert (kept.status_code, kept.json()["answers"]) == (200, {**answers, "frames": None})
    # Each table is asked of the lakehouse on the person's own token.
    assert {route.calls.last.request.headers["authorization"] for route in routes} == {"Bearer dex~olga-own-token"}


def test_a_record_naming_a_table_hidden_from_a_caller_is_none_of_theirs_and_its_setter_clears_it(lakehouse_door: _Door) -> None:
    """The lakehouse lists rex everything but chunk_frames, and cannot say to the workbench whether it is hidden or gone:
    olga's record naming it is no record to rex, his save and clear change nothing, and olga clears her own once
    chunk_frames is hidden from her too."""
    dataset = "lake~acme$films"
    answers = {"search": "chunks", "search.key_fields": ["doc_id", "chunk_id"], "search.title": ["namn"], "scores": None}
    lakehouse_door.views["dex~rex"].hidden = {"chunk_frames"}
    with lakehouse_router(assert_all_called=False) as lakehouse:
        for table in ("documents", "chunks", "chunk_frames"):
            lakehouse.post(_door(table), params={"delimiter": "$"}).mock(return_value=_may(True))
        rex_before = (lakehouse_door.as_("dex~rex").get(f"/descriptors/{dataset}"), lakehouse_door.as_("dex~rex").delete(f"/descriptors/{dataset}"))
        set_ = lakehouse_door.as_(PERSON.subject).put(f"/descriptors/{dataset}", json={"answers": answers})
        rex_after = (lakehouse_door.as_("dex~rex").get(f"/descriptors/{dataset}"), lakehouse_door.as_("dex~rex").delete(f"/descriptors/{dataset}"))
        rex_put = lakehouse_door.as_("dex~rex").put(f"/descriptors/{dataset}", json={"answers": {**answers, "frames": None}})
        still = lakehouse_door.as_(PERSON.subject).get(f"/descriptors/{dataset}").json()["record"]["revision"]
        lakehouse_door.views[PERSON.subject].hidden = {"chunk_frames"}
        cleared = lakehouse_door.as_(PERSON.subject).delete(f"/descriptors/{dataset}")

    assert set_.status_code == 200, set_.text
    assert [(r.status_code, r.content) for r in rex_after] == [(r.status_code, r.content) for r in rex_before]
    assert (rex_put.status_code, still) == (409, set_.json()["revision"])
    assert cleared.status_code == 200, cleared.text


def test_a_reader_who_may_write_nothing_is_answered_alike_whether_or_not_a_record_hidden_from_them_stands(lakehouse_door: _Door) -> None:
    """rex reads documents and chunks, writes none, and is shown no chunk_frames: his save and his clear answer the
    same before and after olga's record naming chunk_frames is set, a valid save 403 and an invalid one 422."""
    dataset = "lake~acme$films"
    answers = {"search": "chunks", "search.key_fields": ["doc_id", "chunk_id"], "search.title": ["namn"], "scores": None}
    lakehouse_door.views["dex~rex"].hidden = {"chunk_frames"}

    def rex() -> list[tuple[int, bytes]]:
        door = lakehouse_door.as_("dex~rex")
        tries = (
            door.put(f"/descriptors/{dataset}", json={"answers": {**answers, "frames": None}}),
            door.put(f"/descriptors/{dataset}", json={"answers": {**answers, "search": "nowhere"}}),
            door.delete(f"/descriptors/{dataset}"),
        )
        return [(r.status_code, r.content) for r in tries]

    with lakehouse_router(assert_all_called=False) as lakehouse:
        for table in ("documents", "chunks", "chunk_frames"):
            lakehouse.post(_door(table), params={"delimiter": "$"}).mock(
                side_effect=lambda request: _may(not request.headers["authorization"].startswith("Bearer dex~rex"))
            )
        before = rex()
        set_ = lakehouse_door.as_(PERSON.subject).put(f"/descriptors/{dataset}", json={"answers": answers})
        after = rex()

    assert set_.status_code == 200, set_.text
    assert ([status for status, _ in before], after) == ([403, 422, 404], before)
