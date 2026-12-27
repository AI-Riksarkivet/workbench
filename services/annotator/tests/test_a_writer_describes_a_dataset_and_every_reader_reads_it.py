"""A person who may write every table a descriptor names sets a plain dataset's descriptor, and every reader reads it.

The annotator's descriptor doors (`annotator.api.v1.endpoints.descriptors`) and send door over its real PostgreSQL, on a
lance-namespace directory catalog written with real pylance and declared as a source the workbench decides for, read by
the organisation acme, the people's standing in the pinned OpenFGA (root `conftest.py::openfga_store`). The viewer reads
the record as a role of its own the annotator's schema grants reading the descriptors table and nothing else.

acme: olga administers it, alice belongs to it, rex belongs to it, annotates project p1 and is refused one table by the archive's catalog; mallory
belongs nowhere.
"""

from __future__ import annotations

import json
import threading
from collections.abc import AsyncGenerator, Iterable, Iterator
from concurrent.futures import ThreadPoolExecutor, wait
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

import lance
import psycopg
import pyarrow as pa
import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from lance_namespace import (
    DescribeTableRequest,
    DescribeTableResponse,
    DropTableRequest,
    LanceNamespace,
)
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool, PoolTimeout
from pydantic import SecretStr

from annotator.annotations import tags
from annotator.api.security import authenticate, current_subject, get_authorizer
from annotator.api.v1.endpoints import descriptors, project_events
from annotator.core.config import AnnotatorSettings
from annotator.projects.models import AnnotationProject, ItemSource, MediaRef, ProjectState, Task, TaskState
from annotator.state.migrate import MigrationRefused
from annotator.state.store import AnnotatorStore
from search.core.config import SearchSettings
from search.main import create_search_app
from tests.arrow_answer import chunk_rows, read_by_chunks, read_table
from tests.films import write_films, write_frames
from tests.lance_manifests import cut_short, leave_newest
from tests.media_catalog import RefusingCatalog, namespace_client, write_table
from tests.openfga import OpenFgaStore
from tests.postgres import StateDatabase
from viewer.core.config import ViewerSettings, get_viewer_settings
from viewer.main import create_viewer_app
from workbench.descriptors import PostgresDescriptors
from workbench.exceptions import register_handlers
from workbench.governed import fga
from workbench.governed.identity import Caller
from workbench.governed.oidc import IDToken
from workbench.governed.principal import Principal
from workbench.lancekit import registry
from workbench.lancekit.confined import as_request
from workbench.lancekit.descriptor import GraphBinding
from workbench.lancekit.introspect import TableAt
from workbench.media.lifespan import make_media_state
from workbench.media.state import AppState


if TYPE_CHECKING:
    from lance.dataset import AlterColumn


FILMS = "archive~acme$films"
#: The films again, in a lakehouse stand-in whose catalog answers each table's uuid.
LAKE_FILMS = "lake~acme$films"
#: A plain table of numbers alone: no column of it could be an item's title.
COUNTS = "archive~acme$counts"
#: The films once more, described by their pipeline's stamp, which takes the topic for an item's title.
REELS = "archive~acme$reels"
#: What the reels' pipeline stamped: beside the wrong title, roles no choice of the form offers (a semantic search, the
#: search's and the atlas's own names, the columns an atlas is coloured by).
REELS_STAMP: dict[str, Any] = {
    "identity": {"key_fields": ["doc_id", "chunk_id"], "doc_key": "doc_id", "doc_key_pattern": "^d[0-9]+$"},
    "document": {
        "table": "documents",
        "media_blob": "media_blob",
        "kind": "video",
        "mime": "media_mime",
        "thumbnail": "thumbnail",
        "thumbnail_mime": "thumbnail_mime",
        "time_base": {"num": "frame_num", "den": "frame_den"},
    },
    "time": {"start": "start", "end": "end"},
    "display": {"title": ["doc_topic"], "body": "text", "metadata": [{"field": "namn", "label": "Name"}]},
    "searches": [
        {
            "name": "speech",
            "row_table": "chunks",
            "fts": {"table": "chunks", "column": "text"},
            "vectors": {"semantic": {"table": "chunks", "column": "text_embedding", "dim": 2, "query_encoder": "text"}},
            "filterable": ["doc_topic"],
        }
    ],
    "atlas": [
        {
            "name": "talk",
            "table": "chunks",
            "x": "atlas_x",
            "y": "atlas_y",
            "cluster": "atlas_cluster",
            "channels": [{"name": "topic", "column": "doc_topic"}],
        }
    ],
    "capabilities": {"frames": "chunk_frames.frame_blob"},
    "frames": {"thumbnail": "frame_thumb", "thumbnail_mime": "frame_thumb_mime"},
}
#: Letters, each with a place and a theme under names no rule takes for an atlas's, and a key no rule takes for one.
LETTERS = "archive~acme$letters"
LETTER_ROWS = pa.table({"letter": ["l1", "l2", "l3"], "text": ["salt", "grain", "rope"], "east": [0.5, 1.5, 2.5], "north": [4.0, 5.0, 6.0], "theme": [0, 1, 1]})
#: olga's answers to what the films' suggestion asks: the chunks are the items, keyed by document and chunk.
ANSWERS: dict[str, Any] = {
    "search": "chunks",
    "search.key_fields": ["doc_id", "chunk_id"],
    "search.title": ["namn"],
    "search.metadata": [{"field": "doc_topic", "label": "Topic"}],
    "embeddings": "chunks.text_embedding",
    "vectors.chunks.text_embedding.model": "text-encoder-1",
    "scores": "chunks.score",
    "scores.model": "scorer-2",
}


#: The name olga's token carries, which the annotator keeps and shows for her.
NAMES = {"keycloak~olga": {"name": "Olga Ek"}}


class _Uuids(RefusingCatalog):
    """A directory catalog answering each table's uuid as a lakehouse does, so a table made again is told apart."""

    def __init__(self, root: Path, uuids: dict[str, str]) -> None:
        super().__init__(root)
        self.uuids = uuids

    def describe_table(self, request: DescribeTableRequest) -> DescribeTableResponse:
        request = as_request(DescribeTableRequest, request)
        described = super().describe_table(request)
        table = (request.id or [""])[-1]
        return described.model_copy(update={"properties": {**(described.properties or {}), "sjobod.uuid": self.uuids.get(table, f"{table}-1")}})


class _People:
    def __init__(
        self,
        annotator: TestClient,
        viewer: TestClient,
        who: list[str],
        lake: _Uuids,
        reader_lake: _Uuids,
        archive: RefusingCatalog,
        reads: dict[str, Any],
        sources: list[dict[str, object]],
    ) -> None:
        self.annotator, self.viewer, self._who, self.lake, self.reads = annotator, viewer, who, lake, reads
        #: The lake's catalog as the viewer's reader (signed out, `anon`) reaches it: a grant taken back is theirs alone.
        self.reader_lake = reader_lake
        #: The archive's catalog as everyone but rex reaches it.
        self.archive = archive
        self.sources = sources

    def as_(self, person: str) -> TestClient:
        self._who[0] = f"keycloak~{person}"
        return self.annotator

    def media(self, dataset: str) -> Any:
        """The dataset's facts as the viewer serves them to a reader."""
        return self.viewer.get(f"/api/datasets/{dataset}").json()


def _table(root: Path, dataset: str, table: str) -> lance.LanceDataset:
    """A table of one of the archive's datasets, as its pipeline writes it."""
    return lance.dataset(namespace_client=namespace_client(root / "archive"), table_id=["acme", dataset, table])


def _rename(root: Path, dataset: str, table: str, column: str, name: str) -> None:
    # Pylance 15.0.0 types what it takes as an iterable of these, and takes each as its own argument.
    _table(root, dataset, table).alter_columns(cast("Iterable[AlterColumn]", {"path": column, "name": name}))


def _reel(root: Path, table: str) -> lance.LanceDataset:
    return _table(root, "reels", table)


def _stamp(root: Path, stamp: dict[str, Any]) -> None:
    """Stamp the reels, as the pipeline that wrote them does."""
    _reel(root, "chunks").update_schema_metadata({"lance_media.descriptor": json.dumps(stamp)})


def _sources(root: Path) -> list[dict[str, object]]:
    return [
        {
            "kind": "namespace",
            "name": "archive",
            "impl": "dir",
            "properties": {"root": str(root / "archive")},
            "annotatable": True,
            "readers": {"orgs": ["acme"]},
        },
        {"kind": "sjobod", "name": "lake", "dir": str(root / "lake"), "identity": "none"},
    ]


@pytest.fixture
def people(
    openfga_store: OpenFgaStore, state_settings: AnnotatorSettings, state_database: StateDatabase, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[_People]:
    write_films(tmp_path / "archive", ["acme", "films"])
    write_films(tmp_path / "lake", ["acme", "films"])
    write_films(tmp_path / "archive", ["acme", "reels"])
    _stamp(tmp_path, REELS_STAMP)
    write_table(tmp_path / "archive", ["acme", "counts", "items"], pa.table({"item_id": [1, 2], "weight": [0.5, 1.5]}))
    openfga_store.write(
        ("user:keycloak~olga", "admin", "org:acme"),
        ("user:keycloak~alice", "member", "org:acme"),
        ("user:keycloak~rex", "member", "org:acme"),
        ("org:acme#member", "reader", "source:archive"),
        ("org:acme", "org", "project:p1"),
        ("user:keycloak~rex", "annotator", "project:p1"),
    )
    reader = state_database.reader()
    state_database.migrate(reader=reader)
    # The deployment's own descriptors, which a test writes one into.
    (tmp_path / "descriptors").mkdir()
    given = {"WORKBENCH_SOURCES": _sources(tmp_path), "WORKBENCH_DESCRIPTOR_DIR": tmp_path / "descriptors", "WORKBENCH_DEFAULT_DATASET": LETTERS}
    settings = AnnotatorSettings.model_validate({**state_database.env(), **given})
    # The archive's catalog lists rex every table and refuses him the documents' rows; the lake's answers each table's uuid.
    archive, refusing, lake = (
        RefusingCatalog(tmp_path / "archive"),
        RefusingCatalog(tmp_path / "archive"),
        _Uuids(tmp_path / "lake", uuids := {}),
    )
    refusing.refused = {"documents"}

    reader_lake = _Uuids(tmp_path / "lake", uuids)

    def connect(source: Any, caller: Any) -> LanceNamespace:
        if source.name == "lake":
            return reader_lake if caller.subject == "anon" else lake
        return refusing if caller.subject == "keycloak~rex" else archive

    monkeypatch.setattr(registry, "connect_as", connect)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncGenerator[None]:
        app.state.resources = AppState(settings=settings)
        app.state.authz = fga.Authorizer(
            fga.make_client(openfga_store.url, credential_file=None, store_id=openfga_store.store_id, model_id=openfga_store.model_id)
        )
        app.state.store = await AnnotatorStore.open(settings)
        await app.state.store.create_project(AnnotationProject(project_id="p1", tenant="acme", slug="films", state=ProjectState.LABELING))
        yield
        app.state.resources.registry.close()
        await app.state.store.close()
        await app.state.authz.close()

    who = ["anon"]
    app = FastAPI(lifespan=lifespan)
    register_handlers(app)
    app.include_router(descriptors.router)
    app.include_router(project_events.router)
    app.include_router(tags.router)
    app.dependency_overrides[current_subject] = lambda: who[0]
    app.dependency_overrides[authenticate] = lambda: Caller(
        principal=Principal.parse(who[0]),
        claims=IDToken.model_validate({"iss": "i", "sub": who[0], "aud": "workbench", "exp": 1, "iat": 1, **NAMES.get(who[0], {})}),
        access_token=SecretStr("t"),
    )
    app.dependency_overrides[get_authorizer] = _authz_of
    reads: dict[str, Any] = {
        "WORKBENCH_DESCRIPTORS_HOST": state_database.host,
        "WORKBENCH_DESCRIPTORS_PORT": state_database.port,
        "WORKBENCH_DESCRIPTORS_DATABASE": state_database.database,
        "WORKBENCH_DESCRIPTORS_USER": reader,
        "WORKBENCH_DESCRIPTORS_SSLMODE": "disable",
    }
    viewer_settings = ViewerSettings.model_validate({**given, **reads})
    viewer = create_viewer_app(viewer_settings)
    viewer.dependency_overrides[get_viewer_settings] = lambda: viewer_settings
    with TestClient(app) as annotator, TestClient(viewer) as viewer_client:
        yield _People(annotator, viewer_client, who, lake, reader_lake, archive, reads, _sources(tmp_path))


def _authz_of(request: Request) -> fga.Authorizer:
    return request.app.state.authz


def _send(client: TestClient, dataset: str) -> Any:
    return client.post("/projects/p1/items", json={"items": [{"source": {"kind": "chunks", "keys": ["d1/0"], "where": dataset}, "media": {"kind": "video"}}]})


def test_an_administrator_describes_a_plain_dataset_and_every_reader_reads_it_as_media(people: _People, state_database: StateDatabase) -> None:
    plain_send = _send(people.as_("olga"), FILMS)
    set_ = people.as_("olga").put(f"/descriptors/{FILMS}", json={"answers": ANSWERS})
    media = people.media(FILMS)
    sent = _send(people.as_("olga"), FILMS)

    assert (plain_send.status_code, plain_send.json()["detail"]) == (
        409,
        f"nothing was sent: dataset {FILMS!r} has no descriptor it can use: it is shown as a plain table, and its items cannot be sent or labelled "
        "until someone who may write its tables describes it",
    )
    assert set_.status_code == 200, set_.text
    record = people.viewer.get(f"/api/datasets/{FILMS}/descriptor").json()
    assert (set_.json()["set_by"], set_.json()["answers"], record["declared"]["identity"], record["declared"]["document"]) == (
        "Olga Ek",
        ANSWERS,
        {"key_fields": ["doc_id", "chunk_id"], "doc_key": "doc_id", "doc_key_pattern": r"^[^\x00-\x1f\x7f]{1,1024}$"},
        {
            "table": "documents",
            "media_blob": "media_blob",
            "kind": "video",
            "mime": "media_mime",
            "thumbnail": "thumbnail",
            "thumbnail_mime": "thumbnail_mime",
            # The films' frame rate, the one pair of int32 columns named as a time base, filled in and kept.
            "time_base": {"num": "frame_num", "den": "frame_den"},
        },
    )
    # The frames answered bring the thumbnail named beside them.
    assert record["declared"]["frames"] == {"thumbnail": "frame_thumb", "thumbnail_mime": "frame_thumb_mime"}
    assert (record["declared"]["sampling"], record["declared"]["capabilities"]) == (
        {
            "scores": {"table": "chunks", "column": "score", "model": "scorer-2"},
            "embeddings": {"table": "chunks", "column": "text_embedding", "model": "text-encoder-1"},
        },
        {"frames": "chunk_frames.frame_blob"},
    )
    assert (media["stamped"], media["declared_by"], media["problem"]) == (True, "person", None)
    # The dataset's schema says whose description gives its roles, by their principal (the viewer reads no names).
    schema = people.viewer.get(f"/api/datasets/{FILMS}/schema").json()
    [frames] = [role["columns"] for table in schema["tables"] for role in table["roles"] if role["role"] == "frames"]
    assert (frames["thumbnail"], frames["thumbnail_mime"]) == (["frame_thumb"], ["frame_thumb_mime"])
    described = schema["description"]
    assert (described["declared_by"], described["set_by"], described["suggested"]) == ("person", "keycloak~olga", False)
    assert datetime.fromisoformat(described["set_at"]) == datetime.fromisoformat(set_.json()["set_at"])
    assert sent.status_code == 201, sent.text
    # The viewer's role reads the descriptors and nothing else the annotator keeps.
    reads = people.reads
    with (
        psycopg.connect(
            host=reads["WORKBENCH_DESCRIPTORS_HOST"],
            port=reads["WORKBENCH_DESCRIPTORS_PORT"],
            dbname=reads["WORKBENCH_DESCRIPTORS_DATABASE"],
            user=reads["WORKBENCH_DESCRIPTORS_USER"],
        ) as conn,
        pytest.raises(psycopg.errors.InsufficientPrivilege),
    ):
        conn.execute(b"SELECT 1 FROM projects")


def _standing(client: TestClient, dataset: str) -> tuple[int, Any]:
    answer = client.get(f"/descriptors/{dataset}")
    body = answer.json()
    return answer.status_code, body if answer.status_code != 200 else {**body, "record": body["record"] and body["record"]["set_by"]}


def test_only_who_may_clear_a_record_replaces_it_and_each_is_told_beforehand_what_a_save_would_answer(people: _People) -> None:
    """olga's record names documents, chunks and chunk_frames. alice may read every table and write none; rex is refused
    documents, which it cannot do without. A save naming fewer tables replaces the record for neither: each is answered
    what their clear is, and the form's read tells each so before they fill it in."""
    before = _standing(people.as_("olga"), FILMS)
    people.as_("olga").put(f"/descriptors/{FILMS}", json={"answers": ANSWERS})
    narrower = {**ANSWERS, "frames": None}
    puts = {person: people.as_(person).put(f"/descriptors/{FILMS}", json={"answers": narrower}) for person in ("alice", "rex", "mallory")}
    clears = {person: people.as_(person).delete(f"/descriptors/{FILMS}") for person in ("alice", "rex")}
    standings = {person: _standing(people.as_(person), FILMS) for person in ("olga", "alice", "rex")}
    stamped = {person: _standing(people.as_(person), REELS) for person in ("olga", "alice")}
    rex_send = _send(people.as_("rex"), FILMS)

    may_not = "only an administrator of an organisation that reads source 'archive' may describe its datasets"
    not_yours = f"no description a person set applies to dataset {FILMS!r}"
    every = {"chunk_frames": True, "chunks": True, "documents": True}
    assert before == (200, {"record": None, "may_set": True, "refusal": None, "may_clear": False, "writable": every})
    assert {person: (r.status_code, r.json()["detail"]) for person, r in puts.items()} == {
        "alice": (403, may_not),
        # rex may write nothing: his save is refused as it would be with no record, saying nothing of the one he cannot see.
        "rex": (403, may_not),
        "mallory": (403, "keycloak~mallory may not read source 'archive'"),
    }
    assert {person: (r.status_code, r.json()["detail"]) for person, r in clears.items()} == {"alice": (403, may_not), "rex": (404, not_yours)}
    assert standings == {
        "olga": (200, {"record": "Olga Ek", "may_set": True, "refusal": None, "may_clear": True, "writable": every}),
        "alice": (200, {"record": "Olga Ek", "may_set": False, "refusal": may_not, "may_clear": False, "writable": dict.fromkeys(every, False)}),
        # rex is refused documents: he is answered as for a dataset with no record.
        "rex": (200, {"record": None, "may_set": False, "refusal": may_not, "may_clear": False, "writable": {"chunk_frames": False, "chunks": False}}),
    }
    assert people.as_("olga").get(f"/descriptors/{FILMS}").json()["record"]["answers"] == ANSWERS
    # Who may describe a dataset may override its pipeline's stamp, and no one else.
    assert stamped == {
        "olga": (200, {"record": None, "may_set": True, "refusal": None, "may_clear": False, "writable": every}),
        "alice": (200, {"record": None, "may_set": False, "refusal": may_not, "may_clear": False, "writable": dict.fromkeys(every, False)}),
    }
    assert (rex_send.status_code, rex_send.json()["detail"]) == (
        409,
        f"nothing was sent: dataset {FILMS!r} has no descriptor it can use: it is shown as a plain table, and its items cannot be sent or labelled "
        "until someone who may write its tables describes it",
    )


def _tag(client: TestClient) -> Any:
    body = {"adds": [{"doc_id": "d1", "keys": [0], "labels": ["speech"]}], "removes": []}
    return client.post("/annotations/tags", params={"project": "p1", "task": "t1", "dataset": FILMS}, json=body)


def test_reading_data_never_waits_on_the_descriptors_database_and_labelling_waits_for_it(people: _People, monkeypatch: pytest.MonkeyPatch) -> None:
    """While the database is away the viewer serves a described dataset as held until its check is due, then as a plain
    table, and one first opened then as a plain table: never a refusal. The annotator, whose doors would otherwise answer
    that the dataset has no descriptor, answers 503 until the database is back, and then labels as before."""
    people.as_("olga").put(f"/descriptors/{FILMS}", json={"answers": ANSWERS})
    task = Task(
        task_id="t1",
        project_id="p1",
        state=TaskState.CLAIMED,
        assignee="keycloak~olga",
        source=ItemSource(kind="chunks", keys=["d1/0"], where=FILMS),
        media=MediaRef(kind="video"),
    )
    portal = people.annotator.portal
    assert portal is not None, "the client runs no app"
    portal.call(people.annotator.app.state.store.send_tasks, "p1", [task])
    held, tagged = people.media(FILMS)["stamped"], _tag(people.as_("olga"))
    reachable = ConnectionPool.connection

    def away(*_: Any, **__: Any) -> Any:
        raise PoolTimeout("couldn't get a connection after 2.00 sec")

    monkeypatch.setattr(ConnectionPool, "connection", away)
    still = people.media(FILMS)["stamped"]
    monkeypatch.setattr(registry, "RECORD_RECHECK_S", 0.0)
    due, first = people.viewer.get(f"/api/datasets/{FILMS}"), people.viewer.get(f"/api/datasets/{LAKE_FILMS}")
    sent_away, tagged_away = _send(people.as_("olga"), FILMS), _tag(people.as_("olga"))
    monkeypatch.setattr(ConnectionPool, "connection", reachable)
    sent_back, tagged_back = _send(people.as_("olga"), FILMS), _tag(people.as_("olga"))

    assert (held, tagged.status_code, still) == (True, 200, True), tagged.text
    assert [(r.status_code, r.json()["stamped"]) for r in (due, first)] == [(200, False), (200, False)]
    assert (sent_away.status_code, tagged_away.status_code, tagged_away.headers.get("retry-after")) == (503, 503, "5")
    assert (sent_back.status_code, tagged_back.status_code) == (201, 200), (sent_back.text, tagged_back.text)


@pytest.mark.parametrize(
    ("gone", "problem"),
    [
        pytest.param(None, None, id="none-set-before"),
        pytest.param("media_blob", "the media, the column media_blob, is not in documents", id="one-set-before-that-fits-no-more"),
    ],
)
def test_the_saver_and_every_reader_who_names_the_revision_see_a_save_and_a_clear_at_once(
    people: _People, tmp_path: Path, gone: str | None, problem: str | None
) -> None:
    """The viewer holds the films as a plain table, nobody having described them, or a column their description names
    being gone; olga's save answers its revision, and a read naming it is answered with the record, before the viewer's
    own check is due; her clear's revision makes them plain again at once."""
    if gone is not None:
        assert people.as_("olga").put(f"/descriptors/{FILMS}", json={"answers": ANSWERS}).status_code == 200
        _table(tmp_path, "films", "documents").drop_columns([gone])
    held = people.media(FILMS)
    plain = held["stamped"]
    revision = people.as_("olga").put(f"/descriptors/{FILMS}", json={"answers": ANSWERS}).json()["revision"]
    unnamed = people.media(FILMS)["stamped"]
    named = people.viewer.get(f"/api/datasets/{FILMS}", params={"descriptor_revision": revision}).json()["stamped"]
    cleared = people.as_("olga").delete(f"/descriptors/{FILMS}").json()["revision"]
    after = people.viewer.get(f"/api/datasets/{FILMS}", params={"descriptor_revision": cleared}).json()["stamped"]

    assert held["problem"] == problem
    assert (plain, unnamed, named, cleared > revision, after) == (False, False, True, True, False)


def test_the_migration_refuses_a_reader_that_does_not_exist_and_grants_it_the_descriptors_alone_once_it_does(state_database: StateDatabase) -> None:
    """The descriptor reader is the platform's to make; the release's migration grants it SELECT on the descriptors and
    nothing else, and refuses to finish, naming it, while it does not exist."""
    role = f"later_{state_database.database.removeprefix('test_')}"[:63]

    with pytest.raises(MigrationRefused) as missing:
        state_database.migrate(reader=role)
    with state_database.connect() as conn:
        conn.execute(f'CREATE ROLE "{role}" LOGIN'.encode())
    state_database.migrate(reader=role)
    with psycopg.connect(host=state_database.host, port=state_database.port, user=role, dbname=state_database.database, autocommit=True) as conn:
        read = conn.execute("SELECT count(*) FROM descriptors").fetchone()
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute("SELECT count(*) FROM tasks")

    assert str(missing.value).startswith(f"the descriptor reader {role} does not exist: the platform makes it with the database")
    assert read == (0,)


#: Which film cites which, a table a graph of the films may be read from.
CITATIONS = pa.table({"doc_id": ["d1"], "cited": ["d2"]})


def _films_graph(relationships: str, *, names: str = "doc_id") -> dict[str, Any]:
    ends = {"source": "Film", "target": "Film", "source_key": "doc_id", "target_key": names}
    return {"nodes": [{"label": "Film", "table": "documents", "key": "doc_id"}], "relationships": [{"type": "CITES", "table": relationships, **ends}]}


def _stated(graph: dict[str, Any]) -> dict[str, Any]:
    """``graph`` as the viewer serves it: what it leaves out said to be none."""
    return GraphBinding.model_validate(graph).model_dump()


@pytest.mark.parametrize(
    ("dataset", "answers", "status", "detail"),
    [
        pytest.param(FILMS, {**ANSWERS, "search.fts": "text"}, 422, "search.fts: stated by Lance, not a person's to answer", id="stated"),
        pytest.param(FILMS, {**ANSWERS, "search": "documents"}, 422, "search: 'documents' is not among its candidates", id="not-a-candidate"),
        pytest.param(
            FILMS,
            {k: v for k, v in ANSWERS.items() if k != "search.key_fields"},
            422,
            "search.key_fields: name the columns that make a row's key",
            id="no-key",
        ),
        pytest.param(
            FILMS,
            {k: v for k, v in ANSWERS.items() if k != "vectors.chunks.text_embedding.model"},
            422,
            "vectors.chunks.text_embedding.model: the vectors rows are compared by name the model that made them",
            id="no-embedding-model",
        ),
        pytest.param(
            FILMS,
            {k: v for k, v in ANSWERS.items() if k != "search.title"},
            422,
            "search.title: name what an item is called: namn, doc_topic could be its title",
            id="no-title",
        ),
        pytest.param(
            FILMS,
            {**ANSWERS, "search.key_fields": ["chunk_id"], "search.doc_key": None},
            422,
            "search.doc_key: name the column that says which document an item is of, or leave the documents out: documents has no chunk_id",
            id="no-document-key",
        ),
        pytest.param(
            FILMS,
            {**ANSWERS, "graph": _films_graph("voyages")},
            422,
            "graph: a part of the graph is read from voyages, which is not in this dataset",
            id="absent-graph-table",
        ),
        pytest.param(
            FILMS,
            {**ANSWERS, "graph": _films_graph("chunks", names="chunk_id")},
            422,
            "graph: CITES names its Film by the column chunk_id, which is int32 where the key of Film, doc_id, is text",
            id="graph-end-of-another-type",
        ),
        pytest.param(FILMS, {**ANSWERS, "graph": "kg_entities"}, 422, "graph: states its node types and the relationships between them", id="no-graph"),
        *(
            pytest.param(COUNTS, {"search": "items", "search.key_fields": ["item_id"], **given}, 422, detail, id=case)
            for case, given, detail in (
                ("atlas-x-alone", {"search.atlas_x": "weight"}, "search.atlas_y: name the column of a point's y beside its x, or leave both out"),
                ("atlas-y-alone", {"search.atlas_y": "weight"}, "search.atlas_x: name the column of a point's x beside its y, or leave both out"),
                (
                    "atlas-groups-alone",
                    {"search.atlas_cluster": "item_id"},
                    "search.atlas_cluster: groups the points of an atlas: name their x and y, or leave it out",
                ),
                (
                    "atlas-x-twice",
                    {"search.atlas_x": "weight", "search.atlas_y": "weight"},
                    "search.atlas_y: 'weight' is a point's x: its y is another column",
                ),
                (
                    "a-list-names-what-is-not-offered",
                    {"search.atlas_x": "weight", "search.atlas_y": "item_id", "search.atlas_topics": ["item_id"]},
                    "search.atlas_topics: item_id not among its candidates",
                ),
            )
        ),
        # A table no text column of which could name an item is described with no title.
        pytest.param(COUNTS, {"search": "items", "search.key_fields": ["item_id"]}, 200, None, id="no-title-could-be"),
    ],
)
def test_an_answer_the_suggestion_does_not_take_is_refused_naming_its_choice(
    people: _People, dataset: str, answers: dict[str, Any], status: int, detail: str | None
) -> None:
    response = people.as_("olga").put(f"/descriptors/{dataset}", json={"answers": answers})

    body = response.json()
    assert (response.status_code, body.get("detail"), body.get("choice")) == (status, detail, detail.partition(":")[0] if detail else None)


def _described(people: _People, dataset: str = REELS) -> dict[str, Any]:
    """What a reader's page is told of the description that applies (the Schema panel's read)."""
    return people.viewer.get(f"/api/datasets/{dataset}/schema").json()["description"]


def _declared(people: _People, dataset: str = REELS) -> dict[str, Any]:
    return people.viewer.get(f"/api/datasets/{dataset}/descriptor").json()["declared"]


def test_a_persons_description_overrides_a_stamp_for_every_reader_until_it_is_cleared_and_writes_nothing_to_the_source(
    people: _People, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """olga corrects the one role the stamp has wrong: everything else stays the stamp's, what no choice offers with it.
    alice, who may not describe, may not override either, and reads by olga's until it is cleared."""
    monkeypatch.setattr(registry, "RECORD_RECHECK_S", 0.0)
    versions = {table: TableAt.of(_reel(tmp_path, table)) for table in ("documents", "chunks", "chunk_frames")}
    stamped, before = _declared(people), _described(people)
    alice = people.as_("alice").put(f"/descriptors/{REELS}", json={"answers": {"search.title": ["namn"]}})

    saved = people.as_("olga").put(f"/descriptors/{REELS}", json={"answers": {"search.title": ["namn"]}})
    declared, described, facts = _declared(people), _described(people), people.media(REELS)
    cleared = people.as_("olga").delete(f"/descriptors/{REELS}")

    assert (before["declared_by"], before["overrides"], alice.status_code) == ("stamp", None, 403)
    assert saved.status_code == 200, saved.text
    assert declared == {**stamped, "display": {**stamped["display"], "title": ["namn"]}}
    assert (facts["stamped"], facts["declared_by"], described["set_by"]) == (True, "person", "keycloak~olga")
    assert described["overrides"] == {"differs": ["search.title"], "changed": False}
    assert (cleared.status_code, _declared(people), _described(people)["declared_by"]) == (200, stamped, "stamp")
    assert {table: TableAt.of(_reel(tmp_path, table)) for table in versions} == versions


def test_the_columns_a_person_places_the_items_by_draw_every_readers_atlas_until_they_are_left_out(
    people: _People, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """olga says which columns hold a letter's place and its theme. Each point names the letter it is, which the player
    reads whole by that name: with no column that says which document a letter is of, it is a document of its own."""
    monkeypatch.setattr(registry, "RECORD_RECHECK_S", 0.0)
    write_table(tmp_path / "archive", ["acme", "letters", "letters"], LETTER_ROWS)
    placed = {"search.atlas_x": "east", "search.atlas_y": "north"}
    answers = {"search.key_fields": ["letter"], "search.title": ["text"], **placed, "search.atlas_cluster": "theme"}
    of = {"dataset": LETTERS}

    def described(changed: dict[str, Any]) -> None:
        saved = people.as_("olga").put(f"/descriptors/{LETTERS}", json={"answers": {**answers, **changed}})
        assert saved.status_code == 200, saved.text

    def points() -> list[dict[str, Any]]:
        _, chunks = read_by_chunks(people.viewer, "/api/atlas/points", of)
        return [{name: row[name] for name in ("doc", "x", "y", "cluster") if name in row} for row in chunk_rows(chunks)]

    described({})
    grouped, answered = points(), people.as_("olga").get(f"/descriptors/{LETTERS}").json()["record"]["answers"]
    parts, read = read_by_chunks(people.viewer, "/api/doc-chunks", {**of, "key": "l2"})
    described({"search.atlas_cluster": None})
    ungrouped = points()
    coloured: list[list[str]] = []
    for topics in (["text"], None):
        described({"search.atlas_topics": topics})
        coloured.append([channel["name"] for channel in _declared(people, LETTERS)["atlas"][0]["channels"]])
    described(dict.fromkeys((*placed, "search.atlas_cluster")))
    left_out = people.viewer.get("/api/atlas/status", params=of).status_code

    places = [{"doc": "l1", "x": 0.5, "y": 4.0}, {"doc": "l2", "x": 1.5, "y": 5.0}, {"doc": "l3", "x": 2.5, "y": 6.0}]
    assert grouped == [{**place, "cluster": theme} for place, theme in zip(places, (0, 1, 1), strict=True)]
    assert answered == answers
    assert ([part["rows"] for part in parts.to_pylist()], [chunk.status_code for chunk in read]) == ([1], [200])
    # Nothing but her own answer made a topic's column a colour, so it goes with it.
    assert coloured == [["text"], []]
    assert (ungrouped, left_out) == (places, 404)


@pytest.mark.parametrize(
    ("answers", "differs"),
    [({"frames.thumbnail": None, "frames.thumbnail_mime": None}, ["frames.thumbnail", "frames.thumbnail_mime"]), ({"frames": None}, ["frames"])],
    ids=["its thumbnail alone", "its frames, and what they bring"],
)
def test_a_stamps_frames_left_out_are_named_as_what_the_description_differs_in(
    people: _People, monkeypatch: pytest.MonkeyPatch, answers: dict[str, None], differs: list[str]
) -> None:
    monkeypatch.setattr(registry, "RECORD_RECHECK_S", 0.0)

    saved = people.as_("olga").put(f"/descriptors/{REELS}", json={"answers": answers})

    assert saved.status_code == 200, saved.text
    assert _described(people)["overrides"]["differs"] == differs


def test_a_stamps_own_atlas_is_changed_under_its_name_and_colours_and_left_out_whole(people: _People, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(registry, "RECORD_RECHECK_S", 0.0)
    atlas = {"name": "voyage", "table": "letters", "x": "east", "y": "north", "cluster": "theme", "channels": [{"name": "word", "column": "text"}]}
    stamp = {"identity": {"key_fields": ["letter"]}, "display": {"title": ["text"]}, "search": {"row_table": "letters"}, "atlas": [atlas]}
    write_table(tmp_path / "archive", ["acme", "letters", "letters"], LETTER_ROWS, descriptor=stamp)
    stamped = _declared(people, LETTERS)["atlas"]
    form = people.viewer.get(f"/api/datasets/{LETTERS}/descriptor/suggestion").json()

    def overridden(answers: dict[str, Any]) -> tuple[Any, Any]:
        saved = people.as_("olga").put(f"/descriptors/{LETTERS}", json={"answers": answers})
        assert saved.status_code == 200, saved.text
        return _declared(people, LETTERS)["atlas"], _described(people, LETTERS)["overrides"]["differs"]

    turned = overridden({"search.atlas_x": "north", "search.atlas_y": "east"})
    ungrouped = overridden({"search.atlas_cluster": None})
    left_out = overridden({"search.atlas_x": None, "search.atlas_y": None, "search.atlas_cluster": None})

    chosen = {role: form["search"]["value"][role]["value"] for role in ("atlas_x", "atlas_y", "atlas_cluster")}
    assert (chosen, form["atlas"]) == ({"atlas_x": "east", "atlas_y": "north", "atlas_cluster": "theme"}, [])
    assert turned == ([{**stamped[0], "x": "north", "y": "east"}], ["search.atlas_x", "search.atlas_y"])
    # What is not answered again stays as it was described last.
    assert ungrouped == ([{**stamped[0], "x": "north", "y": "east", "cluster": None}], ["search.atlas_x", "search.atlas_y", "search.atlas_cluster"])
    assert left_out == ([], ["atlas"])


def test_the_topics_a_person_names_are_on_every_atlas_of_the_items_and_a_stamps_other_colours_are_kept(
    people: _People, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The stamp names one topic, by a name of its own: olga puts a broader one before it, which another answer leaves as it
    is, and then takes both out, which another answer leaves so too: the stamp's is the colour it was. A topic whose name
    the stamp gives a colour of another column gets one of its own."""
    monkeypatch.setattr(registry, "RECORD_RECHECK_S", 0.0)
    rows = LETTER_ROWS.append_column("era", pa.array(["old"] * LETTER_ROWS.num_rows)).append_column("hand", pa.array(["a"] * LETTER_ROWS.num_rows))
    colours = [{"name": "hand", "column": "text"}, {"name": "period", "column": "era"}]
    atlas = {"name": "voyage", "table": "letters", "x": "east", "y": "north", "channels": colours, "topics": ["period"]}
    stamp = {"identity": {"key_fields": ["letter"]}, "display": {"title": ["text"]}, "search": {"row_table": "letters"}, "atlas": [atlas]}
    write_table(tmp_path / "archive", ["acme", "letters", "letters"], rows, descriptor=stamp)
    offered = people.viewer.get(f"/api/datasets/{LETTERS}/descriptor/suggestion").json()["search"]["value"]["atlas_topics"]

    def overridden(answers: dict[str, Any]) -> tuple[Any, Any, Any]:
        saved = people.as_("olga").put(f"/descriptors/{LETTERS}", json={"answers": answers})
        assert saved.status_code == 200, saved.text
        [drawn] = _declared(people, LETTERS)["atlas"]
        return [(c["name"], c["column"]) for c in drawn["channels"]], drawn["topics"], _described(people, LETTERS)["overrides"]["differs"]

    broader = overridden({"search.atlas_topics": ["hand", "era"]})
    unasked = overridden({"search.title": ["text"]})
    none = overridden({"search.atlas_topics": None})
    still_none = overridden({"search.title": ["hand"]})
    _, [chunk] = read_by_chunks(people.viewer, "/api/atlas/points", {"dataset": LETTERS})

    assert (offered["value"], "hand" in offered["candidates"]) == (["era"], True)
    assert broader == ([("hand", "text"), ("period", "era"), ("hand_2", "hand")], ["hand_2", "period"], ["search.atlas_topics"])
    assert unasked == broader
    assert none == ([("hand", "text"), ("period", "era")], [], ["search.atlas_topics"])
    assert still_none == (*none[:2], ["search.title", "search.atlas_topics"])
    assert {name for name in chunk_rows([chunk])[0] if name.startswith("channel:")} == {"channel:hand", "channel:period"}


def test_a_record_naming_its_graph_by_the_published_contract_reads_as_the_graph_it_is(people: _People, state_database: StateDatabase, tmp_path: Path) -> None:
    """A person's record kept from when a graph was picked by its entities table: every reader reads the graph, and the
    form is given it as an answer it can send again."""
    kg = {
        "kg_entities": {"entity_id": ["e"], "name": ["Ada"], "entity_type": ["PERSON"], "mention_count": [1]},
        "kg_chunks": {"chunk_id": ["c"], "doc_id": ["d1"], "start_s": [0.0], "end_s": [1.0], "text": ["t"], "title": ["T"]},
        "kg_mentions": {"source_entity_id": ["e"], "target_chunk_id": ["c"]},
        "kg_relationships": {"source_entity_id": ["e"], "target_entity_id": ["e"], "description": ["d"]},
    }
    for name, columns in kg.items():
        write_table(tmp_path / "archive", ["acme", "films", name], pa.table(columns))
    assert people.as_("olga").put(f"/descriptors/{FILMS}", json={"answers": ANSWERS}).status_code == 200
    stated = _declared(people, FILMS)["graph"]
    with state_database.connect() as conn:
        (document,) = conn.execute("SELECT document FROM descriptors").fetchone() or ({},)
        assert isinstance(document, dict)
        declared = {name: role for name, role in document["declared"].items() if name != "graph"}
        document["declared"] = {
            **declared,
            "capabilities": {**declared["capabilities"], "graph": "kg_entities"},
            "graph_presets": {"clip_title_column": "title"},
        }
        document["answers"] |= {"graph": "kg_entities", "graph.clip_title": "title"}
        conn.execute("UPDATE descriptors SET document = %s", [Jsonb(document)])
    people.viewer.app.state.resources.registry.forget(FILMS)

    standing = people.as_("olga").get(f"/descriptors/{FILMS}").json()["record"]["answers"]

    assert [node["label"] for node in stated["nodes"]] == ["Entity", "Chunk"]
    assert (_declared(people, FILMS)["graph"], standing) == (stated, {**ANSWERS, "graph": stated})
    assert people.as_("olga").put(f"/descriptors/{FILMS}", json={"answers": standing}).status_code == 200


def test_every_read_that_names_a_saved_revision_waits_for_the_check_the_first_one_started(people: _People, monkeypatch: pytest.MonkeyPatch) -> None:
    # A page reads its facts, its schema and its suggestion together after a save, each naming the revision.
    assert _described(people)["declared_by"] == "stamp"
    saved = people.as_("olga").put(f"/descriptors/{REELS}", json={"answers": {"search.title": ["namn"]}})
    assert saved.status_code == 200, saved.text
    known = {"descriptor_revision": saved.json()["revision"]}
    asked, answer = threading.Event(), threading.Event()
    revision = PostgresDescriptors.revision

    def held(store: PostgresDescriptors, dataset: str) -> int | None:
        asked.set()
        assert answer.wait(timeout=30)
        return revision(store, dataset)

    monkeypatch.setattr(PostgresDescriptors, "revision", held)
    read = lambda: people.viewer.get(f"/api/datasets/{REELS}", params=known).json()["declared_by"]  # noqa: E731 - one read, sent twice
    with ThreadPoolExecutor(max_workers=2) as page:
        first = page.submit(read)
        assert asked.wait(timeout=30)
        second = page.submit(read)
        # The second has nothing right to answer yet; a wrong answer comes at once, so half a second is long enough.
        wait([second], timeout=0.5)
        answer.set()

        assert (first.result(), second.result()) == ("person", "person")


def test_search_and_a_send_read_by_the_override_as_the_viewer_does(people: _People) -> None:
    """The items made another table: search answers from it, and a unit is read against the key it now has."""
    settings = SearchSettings.model_validate(
        # No model runs: a full-text search asks none.
        {**people.reads, "WORKBENCH_SOURCES": people.sources, "WORKBENCH_EMBED_URL": "http://127.0.0.1:9", "WORKBENCH_RERANK_URL": "http://127.0.0.1:9"}
    )
    items = {"document.title": ["namn"], "search": "chunk_frames", "search.key_fields": ["doc_id", "chunk_id"], "search.filterable": ["doc_id"]}
    item = {"source": {"kind": "chunks", "keys": ["d2/0"], "where": REELS}, "media": {"kind": "video"}}

    with TestClient(create_search_app(make_media_state(settings), settings)) as search:

        def rows(q: str) -> tuple[int, int]:
            answer = search.get("/api/search", params={"dataset": REELS, "q": q, "mode": "fts"} | known)
            return answer.status_code, read_table(answer).num_rows

        known: dict[str, int] = {}
        stamped = rows("kungen"), rows("karta")
        saved = people.as_("olga").put(f"/descriptors/{REELS}", json={"answers": items})
        assert saved.status_code == 200, saved.text
        known = {"descriptor_revision": saved.json()["revision"]}
        overridden = rows("kungen"), rows("karta")
    olga = people.as_("olga")
    sent = olga.post("/projects/p1/items", json={"items": [item]})
    items_of = [task["source"]["table"] for task in olga.get("/projects/p1/tasks", params={"include": "details"}).json()["details"]]

    assert (stamped, overridden) == (((200, 1), (200, 0)), ((200, 0), (200, 1)))
    assert (sent.status_code, items_of) == (201, ["archive~acme$reels$chunk_frames"]), sent.text


def test_answers_are_judged_by_the_columns_the_tables_have_as_they_are_saved(people: _People, tmp_path: Path) -> None:
    """The annotator holds the dataset as olga's page opened it: she answers by what its table is called since."""
    olga = people.as_("olga")
    olga.get(f"/descriptors/{COUNTS}")
    _rename(tmp_path, "counts", "items", "item_id", "ref")

    saved = olga.put(f"/descriptors/{COUNTS}", json={"answers": {"search": "items", "search.key_fields": ["ref"]}})

    assert saved.status_code == 200, saved.text
    assert _declared(people, COUNTS)["identity"]["key_fields"] == ["ref"]


def test_a_persons_description_stands_at_the_versions_it_fits_and_a_refresh_says_what_newer_ones_lack(people: _People, tmp_path: Path) -> None:
    people.as_("olga").put(f"/descriptors/{FILMS}", json={"answers": ANSWERS})
    opened = people.media(FILMS)["tables"]
    _rename(tmp_path, "films", "documents", "frame_num", "rate_num")

    refreshed = people.viewer.get(f"/api/datasets/{FILMS}", params={"latest": "true"}).json()
    page = {"at": [f"{name}@{table['version']}@{table['committed_at']}" for name, table in opened.items()]}
    still_open = people.viewer.get(f"/api/datasets/{FILMS}/schema", params=page).json()["description"]

    lacks = {"document.time_base": "the frame or sample rate, the column frame_num, is not in documents"}
    assert [(read["declared_by"], read["left_out"], read["problem"]) for read in (still_open, refreshed)] == [("person", {}, None), ("person", lacks, None)]


def test_a_save_keeps_what_the_tables_lost_as_it_was_named_and_each_part_comes_back_with_its_column(
    people: _People, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Over a stamp and over olga's own description alike. The form she changes one role in names every other as the
    description does, the lost ones too, and a role it leaves out holds nothing the tables suggest."""
    monkeypatch.setattr(registry, "RECORD_RECHECK_S", 0.0)
    olga = people.as_("olga")
    stamped, answers = _declared(people, REELS), {**ANSWERS, "frames": None}
    assert olga.put(f"/descriptors/{FILMS}", json={"answers": answers}).status_code == 200
    described = _declared(people, FILMS)
    lost = [("chunks", name) for name in ("text", "text_embedding", "atlas_x", "score")] + [("documents", "frame_num")]
    for dataset, (table, column) in ((dataset, at) for dataset in ("films", "reels") for at in lost):
        _rename(tmp_path, dataset, table, column, f"old_{column}")

    form = people.viewer.get(f"/api/datasets/{FILMS}/descriptor/suggestion", params={"latest": "true"}).json()
    items = form["search"]["value"]
    saves = [
        olga.put(f"/descriptors/{FILMS}", json={"answers": {**answers, "search.title": ["doc_topic"]}}),
        olga.put(f"/descriptors/{REELS}", json={"answers": {"search.title": ["namn"]}}),
    ]
    short = [people.media(dataset)["left_out"].keys() for dataset in (FILMS, REELS)]
    for dataset, (table, column) in ((dataset, at) for dataset in ("films", "reels") for at in lost):
        _rename(tmp_path, dataset, table, f"old_{column}", column)
    whole = [people.viewer.get(f"/api/datasets/{dataset}", params={"latest": "true"}).json()["left_out"] for dataset in (FILMS, REELS)]

    assert (items["atlas_x"]["value"], form["embeddings"]["value"]) == ("atlas_x", "chunks.text_embedding")
    assert (form["frames"]["value"], "chunk_frames" in [option["table"] for option in form["frames"]["candidates"]]) == (None, True)
    assert [saved.status_code for saved in saves] == [200, 200], [saved.text for saved in saves]
    of_both = {"search.fts", "search.body", "search.atlas_x", "document.time_base"}
    assert short == [of_both | {"embeddings", "scores"}, of_both | {"vectors.chunks.text_embedding"}]
    assert whole == [{}, {}]
    titled = [{**one, "display": {**one["display"], "title": title}} for one, title in ((described, ["doc_topic", "namn"]), (stamped, ["namn"]))]
    assert [_declared(people, FILMS), _declared(people, REELS)] == titled


@pytest.mark.parametrize("where", [LETTERS, f"{LETTERS}$letters", None], ids=["named", "by-its-table", "the-deployments-default"])
def test_items_whose_text_the_tables_lost_are_not_sent(people: _People, tmp_path: Path, where: str | None) -> None:
    """Letters have no media: with their body text left out there is nothing of them to label. The first is sent, and the
    annotator holds the letters open as their column goes."""
    write_table(tmp_path / "archive", ["acme", "letters", "letters"], LETTER_ROWS)
    olga = people.as_("olga")
    described = {"search.key_fields": ["letter"], "search.title": ["letter"], "search.body": "text"}
    assert (saved := olga.put(f"/descriptors/{LETTERS}", json={"answers": described})).status_code == 200, saved.text

    def send(letter: str) -> Any:
        item = {"source": {"kind": "chunks", "keys": [letter], "where": where}, "media": {"kind": "text"}}
        return olga.post("/projects/p1/items", json={"items": [item]})

    before = send("l1")
    _rename(tmp_path, "letters", "letters", "text", "words")
    after = send("l2")

    assert before.status_code == 201, before.text
    assert (after.status_code, after.json().get("detail")) == (
        409,
        f"nothing was sent: the items of {where or LETTERS} have no text to label: the body text, the column text, is not in letters",
    )


def test_a_send_goes_by_what_a_dataset_held_open_says_now(people: _People, tmp_path: Path) -> None:
    """The annotator holds three datasets as columns of them are renamed. The reels' frame rate is, and their pipeline
    stamps them anew; the films' is, and olga's own description names what they lack, so an item of them is sent without
    a time base; the lake's films lose their media, without which her description says nothing of an item."""
    olga = people.as_("olga")
    for dataset in (FILMS, LAKE_FILMS):
        assert olga.put(f"/descriptors/{dataset}", json={"answers": ANSWERS}).status_code == 200
    for dataset in (REELS, FILMS, LAKE_FILMS):
        olga.get(f"/descriptors/{dataset}")
    for dataset in ("reels", "films"):
        _rename(tmp_path, dataset, "documents", "frame_num", "rate_num")
    lake = lance.dataset(namespace_client=namespace_client(tmp_path / "lake"), table_id=["acme", "films", "documents"])
    lake.drop_columns(["media_blob"])
    document = {**REELS_STAMP["document"], "time_base": {"num": "rate_num", "den": "frame_den"}}
    _stamp(tmp_path, {**REELS_STAMP, "document": document})

    sent, refused = [_send(olga, REELS), _send(olga, FILMS)], _send(olga, LAKE_FILMS)

    assert [send.status_code for send in sent] == [201, 201], [send.text for send in sent]
    tasks = olga.get("/projects/p1/tasks", params={"include": "details"}).json()["details"]
    assert {task["source"]["where"]: task["media"]["time_base"] for task in tasks} == {REELS: {"num": 1, "den": 25}, FILMS: None}
    assert (refused.status_code, refused.json()["detail"]) == (
        409,
        f"dataset {LAKE_FILMS!r} has no descriptor it can use (the media, the column media_blob, is not in documents): it is "
        "shown as a plain table, and its items cannot be sent or labelled until someone who may write its tables describes it",
    )


def test_a_stamp_written_anew_leaves_the_override_in_place_and_is_said_to_have_changed(people: _People, tmp_path: Path) -> None:
    """The record keeps which stamp it overrode, so a new one is told from a table merely written since."""
    people.as_("olga").put(f"/descriptors/{REELS}", json={"answers": {"search.title": ["namn"]}})
    reopened = people.viewer.app.state.resources.registry.forget
    lance.write_dataset(_reel(tmp_path, "chunks").to_table(limit=1), _reel(tmp_path, "chunks").uri, mode="append")
    reopened(REELS)
    appended = _described(people)["overrides"]
    _stamp(tmp_path, {**REELS_STAMP, "display": {**REELS_STAMP["display"], "title": ["namn"], "body": None}})
    reopened(REELS)

    described = _described(people)

    assert appended == {"differs": ["search.title"], "changed": False}
    assert (described["declared_by"], described["overrides"]) == ("person", {"differs": ["search.body"], "changed": True})


def test_the_deployments_file_comes_before_a_persons_description_and_refuses_one(people: _People, tmp_path: Path) -> None:
    people.as_("olga").put(f"/descriptors/{REELS}", json={"answers": {"search.title": ["namn"]}})
    given = {**REELS_STAMP, "display": {"title": ["text"]}}
    (tmp_path / "descriptors" / f"{REELS}.json").write_text(json.dumps(given))
    people.annotator.app.state.resources.registry.forget(REELS)

    refused = people.as_("olga").put(f"/descriptors/{REELS}", json={"answers": {}})

    assert (_described(people)["declared_by"], _declared(people)["display"]["title"]) == ("file", ["text"])
    assert (refused.status_code, refused.json()["detail"]) == (
        409,
        f"the deployment describes dataset {REELS!r} in a file of its own, which stands over any description a person sets",
    )


def test_while_the_descriptions_cannot_be_read_a_stamped_dataset_reads_by_its_stamp_and_says_it_could_not_check(
    people: _People, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An override that can no longer be checked is not served past its bound: the reader gets the stamp, told so, and
    the annotator, which would label by the wrong one, answers 503."""
    people.as_("olga").put(f"/descriptors/{REELS}", json={"answers": {"search.title": ["namn"]}})
    held = _described(people)

    def away(*_: Any, **__: Any) -> Any:
        raise PoolTimeout("couldn't get a connection after 2.00 sec")

    monkeypatch.setattr(ConnectionPool, "connection", away)
    monkeypatch.setattr(registry, "RECORD_RECHECK_S", 0.0)
    unchecked = _described(people)
    sent = _send(people.as_("olga"), REELS)

    assert (held["declared_by"], held["unchecked"]) == ("person", False)
    assert (unchecked["declared_by"], unchecked["unchecked"], unchecked["set_by"]) == ("stamp", True, None)
    assert sent.status_code == 503, sent.text


def test_an_override_naming_a_table_made_again_gives_way_to_the_stamp_and_says_why(people: _People, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(registry, "RECORD_RECHECK_S", 0.0)
    lance.dataset(namespace_client=namespace_client(tmp_path / "lake"), table_id=["acme", "films", "chunks"]).update_schema_metadata(
        {"lance_media.descriptor": json.dumps(REELS_STAMP)}
    )
    people.as_("olga").put(f"/descriptors/{LAKE_FILMS}", json={"answers": {"search.title": ["namn"]}})
    before = _described(people, LAKE_FILMS)["declared_by"]
    people.lake.uuids["documents"] = "documents-2"

    after = _described(people, LAKE_FILMS)

    assert (before, after["declared_by"], after["overrides"]) == ("person", "stamp", None)
    assert after["problem"] == "the documents are read from documents, which was made again since the description was set"


def test_a_named_table_made_again_under_its_name_no_longer_carries_the_record(people: _People, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The films' frames are written anew, another table under their name: the description stands without them."""
    monkeypatch.setattr(registry, "RECORD_RECHECK_S", 0.0)
    people.as_("olga").put(f"/descriptors/{LAKE_FILMS}", json={"answers": ANSWERS})
    before = people.media(LAKE_FILMS)
    namespace_client(tmp_path / "lake").drop_table(DropTableRequest(id=["acme", "films", "chunk_frames"]))
    write_frames(tmp_path / "lake", ["acme", "films"])
    people.lake.uuids["chunk_frames"] = "chunk_frames-2"

    after = people.media(LAKE_FILMS)

    said = {"frames": "the frames are read from chunk_frames, which was made again since the description was set"}
    assert [(facts["declared_by"], facts["capabilities"], facts["left_out"]) for facts in (before, after)] == [("person", ["frames"], {}), ("person", [], said)]


def test_a_save_judged_on_a_record_that_changed_since_is_not_kept(people: _People) -> None:
    store: AnnotatorStore = people.annotator.app.state.store
    portal = people.annotator.portal
    assert portal is not None, "the client runs no app"
    people.as_("olga").put(f"/descriptors/{FILMS}", json={"answers": ANSWERS})
    first = portal.call(store.descriptor, FILMS)
    assert first is not None
    people.as_("olga").put(f"/descriptors/{FILMS}", json={"answers": {**ANSWERS, "search.title": ["doc_topic"]}})

    stale = portal.call(lambda: store.set_descriptor(first, expected=first.revision))

    assert (stale, people.as_("olga").get(f"/descriptors/{FILMS}").json()["record"]["answers"]["search.title"]) == (None, ["doc_topic"])


def test_a_record_naming_a_dropped_table_is_dead_and_who_may_write_the_rest_clears_or_redescribes_it(
    people: _People, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The archive is read by the workbench as itself, so its listing says documents is gone. Every reader then sees
    a plain table and no reason; olga, who may write the tables that remain, is told the record is dead, and describes the
    dataset again; alice, who may write none, is answered as before."""
    monkeypatch.setattr(registry, "RECORD_RECHECK_S", 0.0)
    people.as_("olga").put(f"/descriptors/{FILMS}", json={"answers": ANSWERS})
    before = people.media(FILMS)["stamped"]
    alice_before = _standing(people.as_("alice"), FILMS)
    namespace_client(tmp_path / "archive").drop_table(DropTableRequest(id=["acme", "films", "documents"]))

    reads = [people.media(FILMS) for _ in range(2)]
    olga = people.as_("olga").get(f"/descriptors/{FILMS}").json()
    alice = _standing(people.as_("alice"), FILMS)
    again = people.as_("olga").put(f"/descriptors/{FILMS}", json={"answers": ANSWERS})
    after = people.media(FILMS)["stamped"]

    assert (before, [(r["stamped"], r["problem"], sorted(r["tables"])) for r in reads]) == (True, [(False, None, ["chunk_frames", "chunks"])] * 2)
    assert (olga["record"]["dead"], olga["may_set"], olga["may_clear"]) == (True, True, True)
    assert alice == (200, {**alice_before[1], "writable": {"chunk_frames": False, "chunks": False}})
    assert (again.status_code, after) == (200, True), again.text


def test_a_dropped_table_costs_the_roles_read_from_it_alone_and_a_save_keeps_them_until_they_are_left_out(
    people: _People, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The archive's listing says the tables olga's graph and her frames are read from are gone: every reader goes on
    reading the dataset by her description, told what is left out of it. She may save it again as it is, and it is whole once the tables are back, or without them."""
    monkeypatch.setattr(registry, "RECORD_RECHECK_S", 0.0)
    write_table(tmp_path / "archive", ["acme", "films", "citations"], CITATIONS)
    graph = _films_graph("citations", names="cited")
    saved = people.as_("olga").put(f"/descriptors/{FILMS}", json={"answers": {**ANSWERS, "graph": graph}})
    before = people.media(FILMS)
    for dropped in ("citations", "chunk_frames"):
        namespace_client(tmp_path / "archive").drop_table(DropTableRequest(id=["acme", "films", dropped]))

    after = people.media(FILMS)
    assert (saved.status_code, after["declared_by"], after["problem"]) == (200, "person", None), saved.text
    declared = _declared(people, FILMS)
    standing = people.as_("olga").get(f"/descriptors/{FILMS}").json()
    alice = _standing(people.as_("alice"), FILMS)[1]
    same = people.as_("olga").put(f"/descriptors/{FILMS}", json={"answers": {**ANSWERS, "graph": graph}})
    write_table(tmp_path / "archive", ["acme", "films", "citations"], CITATIONS)
    again = people.media(FILMS)
    without = people.as_("olga").put(f"/descriptors/{FILMS}", json={"answers": {**ANSWERS, "graph": None, "frames": None}})
    anew = people.media(FILMS)

    lost = "a part of the graph is read from citations, which is not in this dataset"
    assert (before["capabilities"], before["left_out"], after["capabilities"], declared["graph"]) == (["frames", "graph"], {}, [], None)
    assert after["left_out"] == {"graph": lost, "frames": "the frames are read from chunk_frames, which is not in this dataset"}
    assert (standing["record"]["dead"], standing["may_set"], standing["may_clear"]) == (False, True, True)
    assert (alice["record"], alice["may_set"]) == ("Olga Ek", False)
    assert (same.status_code, again["capabilities"], list(again["left_out"])) == (200, ["graph"], ["frames"]), same.text
    assert (without.status_code, anew["declared_by"], anew["left_out"]) == (200, "person", {}), without.text


def test_a_table_of_a_records_graph_refused_a_reader_or_made_again_costs_them_the_graph_alone(people: _People, tmp_path: Path) -> None:
    """The lake lists the reader the table olga's graph is read from and refuses them its rows, which their page then names;
    then the table is made again, another one under its name, which the description says."""
    write_table(tmp_path / "lake", ["acme", "films", "citations"], CITATIONS)
    answers = {**ANSWERS, "graph": _films_graph("citations", names="cited")}
    assert people.as_("olga").put(f"/descriptors/{LAKE_FILMS}", json={"answers": answers}).status_code == 200
    reopened = people.viewer.app.state.resources.registry.forget
    people.reader_lake.refused = {"citations"}
    refused = people.media(LAKE_FILMS)
    assert (refused["declared_by"], refused["capabilities"], refused["unreadable"]) == ("person", ["frames"], {"citations": registry.LISTED_NOT_YOURS})
    stated = _declared(people, LAKE_FILMS)["graph"]
    people.reader_lake.refused = set()
    people.lake.uuids["citations"] = "citations-2"
    reopened(LAKE_FILMS)
    remade = _described(people, LAKE_FILMS)
    declared = _declared(people, LAKE_FILMS)

    said = "a part of the graph is read from citations, which"
    assert (refused["left_out"], remade["left_out"]) == (
        {"graph": f"{said} cannot be read: {registry.LISTED_NOT_YOURS}"},
        {"graph": f"{said} was made again since the description was set"},
    )
    assert (remade["declared_by"], remade["problem"]) == ("person", None)
    assert (stated, declared["graph"], declared["display"]["title"]) == (None, None, ["namn"])


def test_a_record_naming_a_table_lance_cannot_read_says_which_and_why_and_one_it_can_do_without_costs_what_is_read_from_it(
    people: _People, tmp_path: Path
) -> None:
    write_table(tmp_path / "archive", ["acme", "films", "citations"], CITATIONS)
    answers = {**ANSWERS, "graph": _films_graph("citations", names="cited")}
    assert people.as_("olga").put(f"/descriptors/{FILMS}", json={"answers": answers}).status_code == 200

    def opened_with(damaged: str) -> dict[str, Any]:
        _table(tmp_path, "films", damaged).update_config({"written": "again"})
        leave_newest(tmp_path / "archive", ["acme", "films", damaged], cut_short)
        people.viewer.app.state.resources.registry.forget(FILMS)
        return people.media(FILMS)

    of_the_graph, of_the_media = opened_with("citations"), opened_with("documents")

    assert (of_the_graph["declared_by"], of_the_graph["problem"], of_the_graph["capabilities"]) == ("person", None, ["frames"])
    assert of_the_graph["left_out"] == {"graph": f"a part of the graph is read from citations, which cannot be read: {of_the_graph['unreadable']['citations']}"}
    assert (of_the_media["declared_by"], of_the_media["problem"]) == (
        None,
        f"the documents are read from documents, which cannot be read: {of_the_media['unreadable']['documents']}",
    )


def test_its_setter_clears_a_record_whatever_its_tables_and_no_one_else_a_record_they_cannot_see(people: _People) -> None:
    """rex is refused documents, so olga's record does not apply to him: his save meets it as a lost race and his clear
    as no record; olga clears her own while a table it names is refused to her too."""
    people.as_("olga").put(f"/descriptors/{FILMS}", json={"answers": ANSWERS})
    rex_put = people.as_("rex").put(f"/descriptors/{FILMS}", json={"answers": {**ANSWERS, "frames": None}})
    rex_clear = people.as_("rex").delete(f"/descriptors/{FILMS}")
    kept = people.as_("olga").get(f"/descriptors/{FILMS}").json()["record"]["revision"]
    people.archive.refused = {"documents"}

    cleared = people.as_("olga").delete(f"/descriptors/{FILMS}")

    assert (rex_put.status_code, rex_put.json()["detail"]) == (
        403,
        "only an administrator of an organisation that reads source 'archive' may describe its datasets",
    )
    assert (rex_clear.status_code, rex_clear.json()["detail"]) == (404, f"no description a person set applies to dataset {FILMS!r}")
    assert (cleared.status_code, cleared.json()["revision"] > kept) == (200, True), cleared.text


@pytest.mark.parametrize(
    ("taken", "frames"),
    [
        pytest.param("refused", {"frames": f"the frames are read from chunk_frames, which cannot be read: {registry.LISTED_NOT_YOURS}"}, id="refused"),
        # The lake is read as nobody and lists every caller the same tables, so one it leaves out is one it does not have.
        pytest.param("hidden", {"frames": "the frames are read from chunk_frames, which is not in this dataset"}, id="left-out-of-the-listing"),
    ],
)
def test_a_reader_whose_grant_on_a_named_table_is_taken_back_reads_by_what_the_record_can_do_without_it(
    people: _People, monkeypatch: pytest.MonkeyPatch, taken: str, frames: dict[str, str]
) -> None:
    """Without the frames the record still describes the films to them, and says so; without the documents it does not,
    and they see the plain rest and nothing of the record."""
    monkeypatch.setattr(registry, "RECORD_RECHECK_S", 0.0)
    people.as_("olga").put(f"/descriptors/{LAKE_FILMS}", json={"answers": ANSWERS})
    before = people.media(LAKE_FILMS)
    setattr(people.reader_lake, taken, {"chunk_frames"})
    without_frames = people.media(LAKE_FILMS)
    setattr(people.reader_lake, taken, {"documents"})
    without_documents = people.media(LAKE_FILMS)

    reads = [(read["declared_by"], read["left_out"], read["problem"], sorted(read["tables"])) for read in (before, without_frames, without_documents)]
    assert reads == [
        ("person", {}, None, ["chunk_frames", "chunks", "documents"]),
        ("person", frames, None, ["chunks", "documents"]),
        (None, {}, None, ["chunk_frames", "chunks"]),
    ]


def test_a_restart_of_the_database_ends_no_reader_session_that_matters(people: _People, state_database: StateDatabase, monkeypatch: pytest.MonkeyPatch) -> None:
    """The reader's pooled connections are ended under it, as a restart ends them: the next check takes a fresh one."""
    people.as_("olga").put(f"/descriptors/{FILMS}", json={"answers": ANSWERS})
    before = people.media(FILMS)["stamped"]
    with psycopg.connect(host=state_database.host, port=state_database.port, user=state_database.user, dbname=state_database.database) as conn:
        ended = conn.execute(
            b"SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE usename = %s", (people.reads["WORKBENCH_DESCRIPTORS_USER"],)
        ).fetchone()
    monkeypatch.setattr(registry, "RECORD_RECHECK_S", 0.0)

    after = people.media(FILMS)["stamped"]

    assert (before, ended is not None and ended[0] >= 1, after) == (True, True, True)


def test_a_listing_cut_at_its_bound_establishes_no_table_gone(people: _People, monkeypatch: pytest.MonkeyPatch) -> None:
    """The archive's listing is cut at two of its three tables: the third may lie past the cut, so olga's record naming
    it is not dead, only out of her view."""
    people.as_("olga").put(f"/descriptors/{FILMS}", json={"answers": ANSWERS})
    monkeypatch.setattr(registry, "LISTING_NAMES", 2)
    people.annotator.app.state.resources.registry.forget(FILMS)

    standing = people.as_("olga").get(f"/descriptors/{FILMS}").json()

    assert (standing["record"]["dead"], standing["may_set"], standing["may_clear"]) == (False, False, True)
