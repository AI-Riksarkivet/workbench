"""Who may set a descriptor on a lakehouse read as the person is the lakehouse's to say, asked as that person.

`annotator.api.v1.endpoints.descriptors.require_write` asks the catalog's own door about every table a descriptor names in
one question (``POST /management/v1/access/my-permissions``, `docs/rask/catalog-openapi.json`), on the person's own token,
each id written with the catalog's delimiter, and lets a save through only when every table answers ``can_write_data``.
The lakehouse is a third party, answered by a strict respx router: every call is routed and every route is asked.
"""

from __future__ import annotations

import json
from collections.abc import AsyncGenerator, Callable, Iterator
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import lance
import lance.namespace
import pyarrow as pa
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from lance_namespace import DescribeTableRequest, DescribeTableResponse, ListTablesRequest, ListTablesResponse, TableNotFoundError
from pydantic import SecretStr

from annotator.api import security
from annotator.api.security import authenticate, current_subject, get_authorizer
from annotator.api.v1.endpoints import descriptors
from annotator.api.v1.endpoints.descriptors import require_write
from annotator.core.config import AnnotatorSettings, get_annotator_settings
from annotator.state.store import AnnotatorStore
from tests.films import write_films
from tests.media_catalog import write_table
from tests.postgres import StateDatabase
from tests.rask_doors import lakehouse_router
from workbench.exceptions import ForbiddenError, ServiceUnavailableError, register_handlers
from workbench.governed.identity import Caller
from workbench.governed.oidc import IDToken
from workbench.governed.principal import Principal
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit import registry
from workbench.lancekit.confined import as_request
from workbench.lancekit.descriptor import DeclaredBy, GraphBinding
from workbench.media.state import AppState, dataset_handle
from workbench.media.suggestions import descriptor_suggestion
from workbench.sources import RaskSource


CATALOG = "http://lakehouse.test:2333"
LAKEHOUSE = RaskSource(name="lake", uri=CATALOG)
TABLES = {"chunks": ["acme", "films", "chunks"], "documents": ["acme", "films", "documents"]}
PERSON = LakehouseCaller(subject="dex~olga", token=lambda: "olgas-own-token", admitted=frozenset({"lake"}))


#: The lakehouse's one door for what a caller may do on many objects.
DOOR = f"{CATALOG}/management/v1/access/my-permissions"


def _lets_write(may: Callable[[httpx.Request, str], bool]) -> Callable[[httpx.Request], httpx.Response]:
    """The lakehouse's answer: each table asked about, by its catalog id and in the order asked, writable as ``may`` says
    of the request and the table's own name."""

    def answer(request: httpx.Request) -> httpx.Response:
        asked = json.loads(request.content)["items"]
        assert all((item["kind"], item["relations"]) == ("table", ["can_write_data"]) for item in asked)
        verdicts = [
            {"kind": "table", "id": item["id"], "permissions": {"can_write_data": may(request, item["id"].removeprefix("acme$films$"))}} for item in asked
        ]
        return httpx.Response(200, json={"results": verdicts})

    return answer


@pytest.mark.asyncio
async def test_a_table_the_person_may_not_write_refuses_the_save_naming_it_and_every_table_is_one_question() -> None:
    with lakehouse_router(assert_all_called=True) as lakehouse:
        door = lakehouse.post(DOOR, params={"delimiter": "$"}).mock(side_effect=_lets_write(lambda _, table: table == "chunks"))

        with pytest.raises(ForbiddenError, match="^you may read documents but not write it"):
            await require_write(None, LAKEHOUSE, TABLES, PERSON, PERSON.subject)

        assert door.call_count == 1


@pytest.mark.parametrize(
    "failure",
    [
        pytest.param(httpx.ReadTimeout("no answer in time"), id="timeout"),
        pytest.param(httpx.Response(500), id="500"),
        pytest.param(
            httpx.Response(200, json={"results": [{"kind": "table", "id": "acme$films$chunks", "permissions": {"can_write_data": True}}]}),
            id="a-table-left-out",
        ),
    ],
)
@pytest.mark.asyncio
async def test_a_lakehouse_that_does_not_answer_refuses_the_save_as_unavailable(failure: httpx.Response | Exception) -> None:
    with lakehouse_router(assert_all_called=True) as lakehouse:
        lakehouse.post(DOOR, params={"delimiter": "$"}).mock(side_effect=[failure])

        with pytest.raises(ServiceUnavailableError):
            await require_write(None, LAKEHOUSE, TABLES, PERSON, PERSON.subject)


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
        request = as_request(DescribeTableRequest, request)
        if (request.id or [""])[-1] in self.hidden:
            raise TableNotFoundError("Table not found")
        return super().describe_table(request)


class _Door:
    """The doors as one person after another calls them, each on their own view of the lakehouse."""

    def __init__(self, client: TestClient, who: list[LakehouseCaller], views: dict[str, _Hiding]) -> None:
        self.client, self._who, self.views = client, who, views

    @property
    def is_rex(self) -> bool:
        return self._who[0].subject == "dex~rex"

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
        door = lakehouse.post(DOOR, params={"delimiter": "$"}).mock(side_effect=_lets_write(lambda _, table: table != "chunk_frames"))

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
    # The lakehouse is asked on the person's own token.
    assert {call.request.headers["authorization"] for call in door.calls} == {"Bearer dex~olga-own-token"}


def test_a_record_naming_a_table_hidden_from_a_caller_is_none_of_theirs_and_its_setter_clears_it(lakehouse_door: _Door) -> None:
    """The lakehouse lists rex everything but chunk_frames, and cannot say to the workbench whether it is hidden or gone:
    olga's record naming it is no record to rex, his save and clear change nothing, and olga clears her own once
    chunk_frames is hidden from her too."""
    dataset = "lake~acme$films"
    answers = {"search": "chunks", "search.key_fields": ["doc_id", "chunk_id"], "search.title": ["namn"], "scores": None}
    lakehouse_door.views["dex~rex"].hidden = {"chunk_frames"}
    with lakehouse_router(assert_all_called=False) as lakehouse:
        lakehouse.post(DOOR, params={"delimiter": "$"}).mock(side_effect=_lets_write(lambda *_: True))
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


def test_a_record_whose_graph_alone_names_a_table_hidden_from_a_reader_is_theirs_without_its_graph(lakehouse_door: _Door, tmp_path: Path) -> None:
    """The lakehouse does not list rex the table olga's graph is read from. He reads the dataset by her description, with no
    graph, and no answer of the workbench's names that table; he may write every table he sees, and still neither changes
    nor clears what names one he does not. Once it is hidden from olga too, she may clear her own and change it no more."""
    dataset = "lake~acme$films"
    answers = {"search": "chunks", "search.key_fields": ["doc_id", "chunk_id"], "search.title": ["namn"], "scores": None}
    ends = {"source": "Film", "target": "Film", "source_key": "doc_id", "target_key": "cited"}
    graph = {"nodes": [{"label": "Film", "table": "documents", "key": "doc_id"}], "relationships": [{"type": "CITES", "table": "citations", **ends}]}
    write_table(tmp_path, ["acme", "films", "citations"], pa.table({"doc_id": ["d1"], "cited": ["d2"]}))
    rex = LakehouseCaller(subject="dex~rex", token=lambda: "rexs-own-token", admitted=frozenset({"lake"}))
    lakehouse_door.views[rex.subject].hidden = {"citations"}
    with lakehouse_router(assert_all_called=False) as lakehouse:
        lakehouse.post(DOOR, params={"delimiter": "$"}).mock(side_effect=_lets_write(lambda _, table: table != "citations" or not lakehouse_door.is_rex))
        set_ = lakehouse_door.as_(PERSON.subject).put(f"/descriptors/{dataset}", json={"answers": {**answers, "graph": graph}})
        door = lakehouse_door.as_(rex.subject)
        standing = door.get(f"/descriptors/{dataset}")
        changed = door.put(f"/descriptors/{dataset}", json={"answers": answers})
        cleared = door.delete(f"/descriptors/{dataset}")
        read = dataset_handle(lakehouse_door.client.app.state.resources, dataset, rex)
        lakehouse_door.views[PERSON.subject].hidden = {"citations"}
        olga = lakehouse_door.as_(PERSON.subject)
        hers, clears = olga.get(f"/descriptors/{dataset}").json(), olga.delete(f"/descriptors/{dataset}")

    assert set_.status_code == 200, set_.text
    may_not = "only someone who may read and write every table it names may change it"
    told = standing.json()
    assert told["record"] is not None, "her record is none of his"
    assert (told["record"]["answers"], told["may_set"], told["refusal"], told["may_clear"]) == (answers, False, may_not, False)
    assert (changed.status_code, cleared.status_code, cleared.json()["detail"]) == (409, 403, may_not)
    declared = read.descriptor.declared
    assert declared is not None
    assert (read.descriptor.declared_by, declared.display.title, declared.graph) == (DeclaredBy.PERSON, ["namn"], None)
    said = [standing.text, changed.text, cleared.text, read.descriptor.model_dump_json(), descriptor_suggestion(read).model_dump_json()]
    assert [text for text in said if "citations" in text or "CITES" in text] == []
    whole = GraphBinding.model_validate(graph).model_dump()
    assert (hers["record"]["answers"]["graph"], hers["may_set"], hers["may_clear"], clears.status_code) == (whole, False, True, 200)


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
        lakehouse.post(DOOR, params={"delimiter": "$"}).mock(
            side_effect=_lets_write(lambda request, _: not request.headers["authorization"].startswith("Bearer dex~rex"))
        )
        before = rex()
        set_ = lakehouse_door.as_(PERSON.subject).put(f"/descriptors/{dataset}", json={"answers": answers})
        after = rex()

    assert set_.status_code == 200, set_.text
    assert ([status for status, _ in before], after) == ([403, 422, 404], before)
