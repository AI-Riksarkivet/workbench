"""The annotator's state for its offline tests: a real PostgreSQL database of the test's own.

`state_settings` names the test's database (root `conftest.py::state_database`) in the annotator's settings, the way a
deployment's environment does, so the service's own lifespan (`annotator.main`) opens its store on it. `state_app`
composes a test app from routers with the same store and publish runner, opened in the app's own lifespan: psycopg's
async pool lives on the event loop that opened it, so a test seeds rows through that loop
(`client.portal.call(client.app.state.store.<method>, ...)`), never through one of its own.

`work_client` is the canvas's doors (`annotator.annotations`) and the task doors over that store, on a dataset of a
source outside Sjöbod that git marks annotatable, with no lakehouse declared at all: labeling needs none.
"""

from __future__ import annotations

import asyncio
import json
import logging
import threading
import time
from collections.abc import AsyncGenerator, Callable, Iterator, Mapping, Sequence
from contextlib import ExitStack, asynccontextmanager
from pathlib import Path
from urllib.parse import quote

import pyarrow as pa
import pytest
import uvicorn
from fastapi import APIRouter, FastAPI
from fastapi.testclient import TestClient
from lance import blob_array, blob_field
from starlette.types import Message, Receive, Scope, Send

from annotator.annotations.router import router as annotations_router
from annotator.api.v1.endpoints import assist, project_events, projects, tasks
from annotator.api.v1.endpoints.judge import router as judge_router
from annotator.api.v1.endpoints.sampling import project_router as sampling_project_router
from annotator.api.v1.endpoints.sampling import router as sampling_router
from annotator.core.config import AnnotatorSettings, get_annotator_settings
from annotator.main import app as served_app
from annotator.model_endpoint.stand_in import create_stand_in
from annotator.projects.lakehouse import PublishRunner
from annotator.projects.models import AnnotationProject, ItemSource, MediaRef, Task, TaskState
from annotator.projects.ontology import LabelClass, LabelOntology
from annotator.state.store import AnnotatorStore
from tests.media_catalog import write_table
from tests.model_item import DATASET, DOC, EMBEDDER, PICTURE, SOURCE, UNIT, Build, StandIn
from tests.postgres import StateDatabase
from workbench.exceptions import register_handlers
from workbench.media.state import AppState
from workbench.ns_errors import install_problem_handlers


#: The app the pod serves is built when `annotator.main` is imported. It is imported here, as each worker collects, so
#: which test first reaches for it decides nothing about any test: not its speed, and not the lines it is seen to run.
SERVED_APP = served_app

#: How long a test app waits, as it closes, for the publish runs its doors started: a ceiling for a run that hangs, far
#: past what one takes on a loaded host.
RUNS_END_WITHIN = 30.0

#: The annotatable source outside Sjöbod `work_client` reads, its dataset, and the unit of task t1's item.
WORK_SOURCE = "scans"
WORK_DATASET = f"{WORK_SOURCE}~acme$proj1"
WORK_DOC = "a" * 16
WORK_UNIT = f"/api/annotations/{WORK_DOC}/0/19"
#: The query every call of `work_client` names: project p1, task t1, the dataset.
WORK_QUERY = {"project": "p1", "task": "t1", "dataset": WORK_DATASET}


def unit_path(key: str) -> str:
    """The unit ``key`` in a path of a test's client: encoded for the path, as the app encodes it, and once more, since
    Starlette's client takes a path's encoding off twice (httpx's ``URL.path``, then its own), a server once."""
    return quote(quote(key))


def work_sources(root: Path) -> list[dict[str, object]]:
    """A directory catalog at ``root`` declared as a source outside Sjöbod that git marks annotatable, and nothing else."""
    return [{"kind": "namespace", "name": WORK_SOURCE, "impl": "dir", "properties": {"root": str(root)}, "annotatable": True}]


@pytest.fixture
def state_settings(state_database: StateDatabase, monkeypatch: pytest.MonkeyPatch) -> Iterator[AnnotatorSettings]:
    """The annotator's settings naming this test's database, as the environment a deployment renders."""
    for name, value in state_database.env().items():
        monkeypatch.setenv(name, value)
    get_annotator_settings.cache_clear()
    yield get_annotator_settings()
    get_annotator_settings.cache_clear()


@pytest.fixture
def state_app(state_settings: AnnotatorSettings) -> Callable[..., FastAPI]:
    """Build a test app of the given routers whose lifespan opens the state store and the publish runner."""

    def build(*routers: APIRouter) -> FastAPI:
        @asynccontextmanager
        async def lifespan(app: FastAPI) -> AsyncGenerator[None]:
            store = await AnnotatorStore.open(state_settings)
            # No re-drive started: a test's publish runs only when its door starts it.
            runner = PublishRunner(
                store,
                None,
                lease_seconds=state_settings.publish_lease_seconds,
                redrive_seconds=state_settings.publish_redrive_seconds,
                concurrency=state_settings.publish_concurrency,
            )
            app.state.store, app.state.publish_runner = store, runner
            try:
                yield
            finally:
                # A run a door started ends before its app closes, so how far it got is never a matter of timing. One
                # that does not end is the test's failure, said here, after the app has closed as it always does.
                try:
                    await asyncio.wait_for(runner.idle(), timeout=RUNS_END_WITHIN)
                    stuck: list[str] = []
                except TimeoutError:
                    stuck = sorted(runner.driving)
                await runner.close()
                await store.close()
                assert not stuck, f"the publish runs of {stuck} had not ended {RUNS_END_WITHIN:.0f} s after the test did"

        app = FastAPI(lifespan=lifespan)
        app.state.resources = AppState(settings=state_settings)
        register_handlers(app)
        install_problem_handlers(app, logging.getLogger(__name__))
        for router in routers:
            app.include_router(router)
        return app

    return build


@pytest.fixture
def work_client(state_app: Callable[..., FastAPI], tmp_path: Path) -> Iterator[TestClient]:
    """The annotations and task doors over the store, on `WORK_DATASET` with no lakehouse declared; project p1 holds task
    t1, whose item is the unit `WORK_UNIT` names, claimed by the local person (`anon`)."""
    key_fields = ["doc_id", "speech_id", "chunk_id"]
    chunks = pa.table({"doc_id": [WORK_DOC], "speech_id": pa.array([0], pa.int64()), "chunk_id": pa.array([19], pa.int64())})
    write_table(tmp_path, ["acme", "proj1", "chunks"], chunks, descriptor={"identity": {"key_fields": key_fields}})
    app = state_app(annotations_router, tasks.router)
    app.state.resources = AppState(settings=AnnotatorSettings.model_validate({"WORKBENCH_SOURCES": work_sources(tmp_path)}))
    with TestClient(app) as client:
        store, portal = app.state.store, client.portal
        assert portal is not None, "the client is not running the app"
        portal.call(store.create_project, AnnotationProject(project_id="p1", tenant="acme", slug="p1"))
        task = Task(
            task_id="t1",
            project_id="p1",
            state=TaskState.CLAIMED,
            assignee="anon",
            source=ItemSource(kind="chunks", keys=[f"{WORK_DOC}/0/19"], where=WORK_DATASET),
            media=MediaRef(kind="image"),
        )
        portal.call(store.send_tasks, "p1", [task])
        yield client


@pytest.fixture(scope="module")
def running_stand_in() -> Iterator[StandIn]:
    """The stand-in model endpoint on a socket of its own, recording what it is asked."""
    app = create_stand_in()
    # Its address is known once it listens; the list is the one its recorder fills.
    rig = StandIn(url="http://127.0.0.1", asks=[])

    async def recording(scope: Scope, receive: Receive, send: Send) -> None:
        """The stand-in, with each request it reads kept; its answer passes through as it is sent, byte by byte."""
        if scope["type"] != "http":
            await app(scope, receive, send)
            return
        body = bytearray()

        async def read() -> Message:
            message = await receive()
            if message["type"] == "http.request":
                body.extend(message.get("body", b""))
                if not message.get("more_body", False):
                    headers = dict(scope["headers"])
                    rig.asks.append(
                        {"path": scope["path"], "authorization": headers.get(b"authorization", b"").decode(), "body": json.loads(body) if body else None}
                    )
            return message

        await app(scope, read, send)

    server = uvicorn.Server(uvicorn.Config(recording, host="127.0.0.1", port=0, log_level="warning"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started:
        if not thread.is_alive() or time.monotonic() > deadline:
            raise RuntimeError("the stand-in endpoint did not start")
        time.sleep(0.01)
    port = server.servers[0].sockets[0].getsockname()[1]
    rig.url = f"http://127.0.0.1:{port}"
    yield rig
    server.should_exit = True
    thread.join(timeout=10)


@pytest.fixture
def endpoint(running_stand_in: StandIn) -> str:
    """The stand-in's address, with nothing asked of it yet."""
    running_stand_in.asks.clear()
    return running_stand_in.url


@pytest.fixture
def asks(running_stand_in: StandIn, endpoint: str) -> list[dict[str, object]]:
    """Every call the stand-in was sent by the test that is running."""
    return running_stand_in.asks


def _keys_of(numbers: Sequence[int], kind: pa.DataType) -> pa.Array:
    """``numbers`` as keys of ``kind``: a category is one of their texts."""
    return pa.array(numbers).cast(pa.string()).dictionary_encode() if pa.types.is_dictionary(kind) else pa.array(numbers).cast(kind)


@pytest.fixture
def client_for(state_app: Callable[..., FastAPI], tmp_path: Path) -> Iterator[Build]:
    """The assist, judge, sampling, annotations, project and task doors over the store, on a dataset whose unit has a frame; project p1 holds task
    t1 (the unit, claimed by the local person, labelling with the classes `seal` and `stamp`). ``endpoint`` names the
    model endpoint, or none; ``presents`` is the token the annotator presents to it, ``picture`` the unit's frame, and
    ``judge`` the model the project names as its judge; ``tools_of`` gives a class tools of its own; each of
    ``more_docs`` is a document of its own whose unit `<doc>/0/19` is the item of one more task, unassigned (t2, t3, …).
    ``vectors`` gives each document an embedding the dataset declares (made by `EMBEDDER`), for sampling or with
    ``searchable`` as a vector binding of its search, and ``confidences`` a score column it declares as ``scored_by``'s,
    null for a document it leaves out. With ``default_dataset`` the dataset is the deployment's default and t1 names
    none, as an item sent with no `where` does. With ``vectors_apart`` the identity's key fields leave out the doc key, the embeddings
    are a table of their own, `vectors`, naming each row by those key fields alone, and each document's unit is a chunk of
    its own. ``named_by`` is the type of the key's parts after its document, integers by default. ``classes`` are the
    project's in place of those two. With ``still`` the dataset declares no frames and its items are its
    documents, each a still picture: t1's is DOC."""
    key_fields = ["doc_id", "speech_id", "chunk_id"]
    token = tmp_path / "model-endpoint-token"
    clients = ExitStack()

    def build(
        endpoint: str | None,
        *,
        timeout: float = 30.0,
        tools: Sequence[str] = ("bbox", "polygon"),
        presents: str = "the-annotators-own-token",
        picture: bytes = PICTURE,
        judge: str = "",
        tools_of: dict[str, Sequence[str]] | None = None,
        more_docs: Sequence[str] = (),
        vectors: Mapping[str, Sequence[float]] | None = None,
        confidences: Mapping[str, float] | None = None,
        scored_by: str = "",
        searchable: bool = False,
        default_dataset: bool = False,
        vectors_apart: bool = False,
        named_by: pa.DataType | None = None,
        classes: Sequence[LabelClass] | None = None,
        still: bool = False,
    ) -> TestClient:
        docs = [DOC, *more_docs]
        # Apart, each document's unit is a chunk of its own (19, 20, …), so the key fields name a row without the doc key.
        chunks = [19 + n if vectors_apart else 19 for n in range(len(docs))]
        parts = named_by or pa.int64()
        keys = {"doc_id": docs, "speech_id": _keys_of([0] * len(docs), parts), "chunk_id": _keys_of(chunks, parts)}
        # Apart, the identity names a row by its key fields alone, the doc key beside them (`Identity.doc_key`).
        identity = {"key_fields": key_fields[1:], "doc_key": "doc_id"} if vectors_apart else {"key_fields": key_fields}
        descriptor: dict[str, object] = {"identity": identity, "capabilities": {"frames": "frames.frame"}}
        if still:
            descriptor = {"identity": {"key_fields": ["doc_id"]}, "document": {"table": "frames", "media_blob": "frame", "mime": "frame_mime"}}
        columns: dict[str, object] = dict(keys)
        sampling: dict[str, object] = {}
        if vectors is not None:
            dim = len(next(iter(vectors.values())))
            embedding = pa.array([vectors[doc] for doc in docs], pa.list_(pa.float32(), dim))
            if vectors_apart:
                apart = {"speech_id": keys["speech_id"], "chunk_id": keys["chunk_id"], "embedding": embedding}
                write_table(tmp_path, ["acme", "proj1", "vectors"], pa.table(apart))
            else:
                columns["embedding"] = embedding
            binding = {"table": "vectors" if vectors_apart else "chunks", "column": "embedding", "model": EMBEDDER}
            if searchable:
                descriptor["search"] = {"row_table": "chunks", "vectors": {"image": binding | {"dim": dim, "query_encoder": "image"}}}
            else:
                sampling["embeddings"] = binding
        if confidences is not None:
            columns["model_score"] = pa.array([confidences.get(doc) for doc in docs], pa.float32())
            sampling["scores"] = {"table": "chunks", "column": "model_score", "model": scored_by}
        if sampling:
            descriptor["sampling"] = sampling
        write_table(tmp_path, ["acme", "proj1", "chunks"], pa.table(columns), descriptor=descriptor)
        frames = pa.table(
            {
                **keys,
                "frame_idx": pa.array([0] * len(docs), pa.int64()),
                "frame_mime": ["image/png; charset=binary"] * len(docs),
                "frame": blob_array([picture] * len(docs)),
            },
            schema=pa.schema(
                [
                    ("doc_id", pa.string()),
                    ("speech_id", parts),
                    ("chunk_id", parts),
                    ("frame_idx", pa.int64()),
                    ("frame_mime", pa.string()),
                    blob_field("frame"),
                ]
            ),
        )
        write_table(tmp_path, ["acme", "proj1", "frames"], frames)
        token.write_text(presents + "\n")
        values: dict[str, object] = {
            "WORKBENCH_SOURCES": [{"kind": "namespace", "name": SOURCE, "impl": "dir", "properties": {"root": str(tmp_path)}, "annotatable": True}],
            "ANNOTATOR_MODEL_ENDPOINT_TIMEOUT_SECONDS": timeout,
        }
        if default_dataset:
            values["WORKBENCH_DEFAULT_DATASET"] = DATASET
        if endpoint is not None:
            values |= {"ANNOTATOR_MODEL_ENDPOINT_URL": endpoint, "ANNOTATOR_MODEL_ENDPOINT_TOKEN_FILE": str(token)}
        app = state_app(
            assist.router, judge_router, sampling_router, sampling_project_router, annotations_router, tasks.router, projects.router, project_events.router
        )
        app.state.resources = AppState(settings=AnnotatorSettings.model_validate(values))
        client = clients.enter_context(TestClient(app))
        store, portal = app.state.store, client.portal
        assert portal is not None, "the client is not running the app"
        ontology = LabelOntology(
            classes=classes or [LabelClass.model_validate({"name": name, "tools": list((tools_of or {}).get(name, tools))}) for name in ("seal", "stamp")]
        )
        portal.call(store.create_project, AnnotationProject(project_id="p1", tenant="acme", slug="p1", ontology=ontology, judge_model=judge))
        task = Task(
            task_id="t1",
            project_id="p1",
            state=TaskState.CLAIMED,
            assignee="anon",
            source=ItemSource(kind="chunks", keys=[DOC if still else UNIT], where=None if default_dataset else DATASET),
            media=MediaRef(kind="image"),
            ontology=ontology,
        )
        more = [
            task.model_copy(
                update={
                    "task_id": f"t{n}",
                    "state": TaskState.UNASSIGNED,
                    "assignee": None,
                    "source": ItemSource(kind="chunks", keys=[f"{doc}/0/{chunks[n - 1]}"], where=DATASET),
                }
            )
            for n, doc in enumerate(more_docs, start=2)
        ]
        portal.call(store.send_tasks, "p1", [task, *more])
        return client

    with clients:
        yield build
