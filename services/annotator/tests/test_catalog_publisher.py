"""The concrete CatalogPublisher — the transport half of the publish saga.

`Publisher` is a Protocol precisely so the saga's orchestration tests need no catalog; these are the
tests for the OTHER side of that seam. Driven over a real socket at a create door that records each
request, because the publisher speaks through the stock Lance Namespace SDK, whose REST client is Rust:
what the catalog receives is observable only at a server. What is pinned is the CONTRACT this class
holds up to the saga:

- create posts `mode=exist_ok` with the plan's rows as an Arrow-IPC stream typed by the published
  schema, and the properties JSON-encoded.
- every call presents the annotator's own projected ServiceAccount token, read again for that call
  because the kubelet replaces it before it expires, and names the person the publish is for on
  `x-lance-originator`: the service authors every event the publish produces, so the header is the
  only place the human survives.
- a create the catalog does not take is sent again, which `mode=exist_ok` makes safe, and only
  `CREATE_ATTEMPTS` times.
- a create is never sent a second time before the table is read back: after a 503, an answer of code 18 or none in
  time, the publish takes the version of a table that stands, and otherwise sends a 503'd create again or fails
  saying the outcome is unknown.
"""

from __future__ import annotations

import asyncio
import json
import threading
import time
from collections.abc import Iterator
from pathlib import Path

import pyarrow as pa
import pytest
import uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from annotator.projects import lakehouse
from annotator.projects.lakehouse import CatalogPublisher
from annotator.projects.publish import PUBLISHED_LABELS_SCHEMA, PublishPlan, PublishRefusal
from workbench.exceptions import ServiceUnavailableError
from workbench.lancekit import catalog as catalog_module
from workbench.lancekit.catalog import CommitOutcomeUnknownError


def _plan(rows: int = 1) -> PublishPlan:
    return PublishPlan(
        project_id="p1",
        publish_id="0123456789abcdef",
        rows=[
            dict.fromkeys(PUBLISHED_LABELS_SCHEMA.names)
            | {"project_id": "p1", "task_id": f"t{i}", "shape_type": "bbox", "polygon": [], "attributes": "{}", "difficult": False}
            for i in range(rows)
        ],
    )


def _token(path: Path, value: str) -> Path:
    path.write_text(value)
    return path


class _Call(BaseModel):
    """What one create request carried to the catalog, its header names lower-cased."""

    table_id: str
    params: dict[str, str]
    headers: dict[str, str]
    body: bytes


class _Catalog:
    """A catalog whose create door records each request and answers ``version``, after refusing the first
    ``unavailable`` requests with the spec's 503 code 17 (ServiceUnavailable), after answering the first
    ``outcome_unknown`` ones 500 code 18 (`CommitOutcomeUnknownError`), and after holding the first ``slow`` ones
    ``slow_s`` seconds before it answers; a refused or held create lands when ``lands``. Its table describe answers 503
    while ``describe_unavailable``."""

    def __init__(self) -> None:
        self.url = ""
        self.calls: list[_Call] = []
        self.version = 7
        self.unavailable = 0
        self.outcome_unknown = 0
        self.slow = 0
        self.slow_s = 0.0
        self.lands = False
        self.describe_unavailable = False
        #: Each table the catalog holds, by its id, with its version; any other is not found.
        self.tables: dict[str, int] = {}
        #: Each namespace the catalog holds, by its id, with its properties; any other is not found.
        self.namespaces: dict[str, dict[str, str]] = {}
        #: Namespaces the catalog refuses to describe to this caller (403, the spec's PermissionDenied).
        self.refused: set[str] = set()


@pytest.fixture
def catalog() -> Iterator[_Catalog]:
    door = _Catalog()
    app = FastAPI()

    @app.post("/v1/table/{table_id}/create")
    async def create(table_id: str, request: Request) -> JSONResponse:
        door.calls.append(_Call(table_id=table_id, params=dict(request.query_params), headers=dict(request.headers), body=await request.body()))
        if door.slow:
            door.slow -= 1
            if door.lands:
                door.tables[table_id] = door.version
            await asyncio.sleep(door.slow_s)
            return JSONResponse({"version": door.version})
        if door.unavailable:
            door.unavailable -= 1
            if door.lands:
                door.tables[table_id] = door.version
            return JSONResponse({"error": "the catalog is not taking writes", "code": 17}, status_code=503)
        if door.outcome_unknown:
            door.outcome_unknown -= 1
            if door.lands:
                door.tables[table_id] = door.version
            return JSONResponse({"error": "the commit's outcome is unknown", "code": 18}, status_code=500)
        door.tables.setdefault(table_id, door.version)
        return JSONResponse({"version": door.tables[table_id]})

    @app.post("/v1/table/{table_id}/describe")
    async def describe_table(table_id: str) -> JSONResponse:
        if door.describe_unavailable:
            return JSONResponse({"error": "the catalog's database did not answer", "code": 17}, status_code=503)
        if table_id not in door.tables:
            return JSONResponse({"error": f"table {table_id} not found", "code": 4}, status_code=404)
        return JSONResponse({"version": door.tables[table_id]})

    @app.post("/v1/namespace/{namespace_id}/describe")
    async def describe(namespace_id: str) -> JSONResponse:
        if namespace_id in door.refused:
            return JSONResponse({"error": f"permission denied on {namespace_id}", "code": 15}, status_code=403)
        if namespace_id not in door.namespaces:
            return JSONResponse({"error": f"namespace {namespace_id} not found", "code": 1}, status_code=404)
        return JSONResponse({"properties": door.namespaces[namespace_id]})

    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=0, log_level="warning"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started:
        if not thread.is_alive() or time.monotonic() > deadline:
            raise RuntimeError("uvicorn did not start")
        time.sleep(0.01)
    door.url = f"http://127.0.0.1:{server.servers[0].sockets[0].getsockname()[1]}"
    yield door
    server.should_exit = True
    thread.join(timeout=10)


@pytest.mark.asyncio
async def test_create_posts_exist_ok_with_schema_typed_rows_and_its_run(catalog: _Catalog, tmp_path: Path) -> None:
    catalog.version = 9
    publisher = CatalogPublisher(catalog.url, source="lake", token=lambda: "svc-token", originator="alice")

    version = await publisher.create_table(
        "acme$published$vasa_0123456789ab", _plan(rows=2), properties={"annotation.project_id": "p1"}, run_id="0199a1b2c3d47e5f8a9b0c1d2e3f4a07", inputs=[]
    )

    [call] = catalog.calls
    assert (version, call.table_id) == (9, "acme$published$vasa_0123456789ab")
    assert call.params["mode"] == "exist_ok", "the saga's retry safety RELIES on exist_ok — any other mode re-creates or errors on replay"
    assert json.loads(call.params["properties"]) == {"annotation.project_id": "p1"}
    named = (call.headers["x-rask-run-id"], call.headers["x-rask-job-namespace"], call.headers["x-rask-job"], "x-rask-inputs" in call.headers)
    assert named == ("0199a1b2c3d47e5f8a9b0c1d2e3f4a07", "annotator", "annotate.publish", False), "no captured input names none (§7.2: never fabricate)"
    # The service's bearer authors the events, so the originator header is the only place the human survives.
    assert (call.headers["authorization"], call.headers["x-lance-originator"]) == ("Bearer svc-token", "alice")
    # A readable Arrow-IPC STREAM carrying the published schema: an IPC file, or inferred types, would fail the
    # catalog's reader or type an all-sentinel publish as nulls.
    table = pa.ipc.open_stream(call.body).read_all()
    assert (table.schema.names, table.num_rows) == (list(PUBLISHED_LABELS_SCHEMA.names), 2)


@pytest.mark.asyncio
async def test_the_create_encodes_its_rows_off_the_loop(catalog: _Catalog, monkeypatch: pytest.MonkeyPatch) -> None:
    """A publish's rows are every task's shapes: encoded on the event loop they would freeze every request and the probes.
    The encode here goes on only once a coroutine on the loop releases it, so it is released only off the loop."""
    released: list[bool] = []
    gate = threading.Event()
    encode = lakehouse._arrow_stream_bytes

    def _slow_encode(plan: PublishPlan) -> bytes:
        released.append(gate.wait(timeout=5))
        return encode(plan)

    monkeypatch.setattr(lakehouse, "_arrow_stream_bytes", _slow_encode)

    async def _release() -> None:
        await asyncio.sleep(0.05)
        gate.set()

    publisher = CatalogPublisher(catalog.url, source="lake")
    await asyncio.gather(publisher.create_table("acme$published$t_1", _plan(), properties={}, run_id="0199a1b2c3d47e5f8a9b0c1d2e3f4a07", inputs=[]), _release())

    assert released == [True], "the publish's rows were encoded ON the event loop"


@pytest.mark.asyncio
async def test_every_input_reaches_the_create_as_the_runs_inputs(catalog: _Catalog) -> None:
    """§7.2 over the wire: each captured table version is one of the run's inputs in the catalog Context."""
    await CatalogPublisher(catalog.url, source="lake").create_table(
        "acme$published$t_1",
        _plan(),
        properties={},
        run_id="0199a1b2c3d47e5f8a9b0c1d2e3f4a07",
        inputs=[("lake~acme$media$pages", 24), ("lake~acme$media$letters", 3)],
    )

    assert json.loads(catalog.calls[0].headers["x-rask-inputs"]) == [
        {"table": ["acme", "media", "pages"], "version": 24},
        {"table": ["acme", "media", "letters"], "version": 3},
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("namespaces", "required"),
    [
        pytest.param({"acme": {}, "acme$published": {"rask.requires_run": "true"}}, True, id="the-target-declares-it"),
        pytest.param({"acme": {}, "acme$labels": {"rask.requires_run": "true"}, "acme$labels$mine": {}}, True, id="a-parent-declares-it"),
        pytest.param({"acme": {}, "acme$published": {}}, False, id="none-declares-it"),
        pytest.param({"acme": {}}, False, id="the-target-does-not-exist"),
    ],
)
async def test_the_run_rule_is_read_off_every_namespace_on_the_targets_path(catalog: _Catalog, namespaces: dict[str, dict[str, str]], required: bool) -> None:
    """As the catalog judges a write: the rule binds every namespace beneath the one that declares it."""
    catalog.namespaces = namespaces
    target = max(namespaces, key=len) if required else "acme$published"

    assert await CatalogPublisher(catalog.url, source="lake").requires_run(target) is required


@pytest.mark.asyncio
async def test_every_publish_call_presents_the_workbench_token_of_the_moment_and_names_the_person(catalog: _Catalog) -> None:
    """The workbench's own token as it is when each call is made, and the person the publish is for.

    The token client renews the workbench's client-credentials token before it expires, so a token taken once at
    construction would present an expired credential to every call after the first.
    """
    issued = iter(["token-1", "token-2"])
    publisher = CatalogPublisher(catalog.url, source="lake", token=lambda: next(issued), originator="keycloak~gina")

    await publisher.create_table("acme$published$labels_p1", _plan(), properties={}, run_id="0199a1b2c3d47e5f8a9b0c1d2e3f4a07", inputs=[])
    await publisher.create_table("acme$published$labels_p1", _plan(), properties={}, run_id="0199a1b2c3d47e5f8a9b0c1d2e3f4a07", inputs=[])

    presented = [(call.headers["authorization"], call.headers["x-lance-originator"]) for call in catalog.calls]
    assert presented == [("Bearer token-1", "keycloak~gina"), ("Bearer token-2", "keycloak~gina")]


@pytest.mark.asyncio
async def test_a_create_the_catalog_does_not_take_is_sent_again(catalog: _Catalog, monkeypatch: pytest.MonkeyPatch) -> None:
    """A create answered 503 is sent again rather than failing the publish until the watchdog's next tick: pylance's REST
    client retries nothing itself."""
    monkeypatch.setattr(lakehouse, "CREATE_BACKOFF_S", 0.0)
    catalog.unavailable = lakehouse.CREATE_ATTEMPTS - 1

    version = await CatalogPublisher(catalog.url, source="lake").create_table(
        "acme$published$t_1", _plan(), properties={}, run_id="0199a1b2c3d47e5f8a9b0c1d2e3f4a07", inputs=[]
    )

    assert (version, len(catalog.calls)) == (7, lakehouse.CREATE_ATTEMPTS)


@pytest.mark.asyncio
async def test_a_create_the_catalog_never_takes_fails_after_its_attempts(catalog: _Catalog, monkeypatch: pytest.MonkeyPatch) -> None:
    """The attempts are bounded, and spending them fails the saga run with the catalog's unavailability rather than
    reporting a version the catalog never committed."""
    monkeypatch.setattr(lakehouse, "CREATE_BACKOFF_S", 0.0)
    catalog.unavailable = lakehouse.CREATE_ATTEMPTS

    with pytest.raises(ServiceUnavailableError, match="the catalog is unavailable"):
        await CatalogPublisher(catalog.url, source="lake").create_table(
            "acme$published$t_1", _plan(), properties={}, run_id="0199a1b2c3d47e5f8a9b0c1d2e3f4a07", inputs=[]
        )
    assert len(catalog.calls) == lakehouse.CREATE_ATTEMPTS


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("answer", "lands", "describe_unavailable", "expected"),
    [
        pytest.param("code-18", True, False, 4, id="code-18-and-it-landed"),
        pytest.param("code-18", False, False, "is not there yet, though it may still land", id="code-18-and-it-is-not-there"),
        pytest.param("no-answer-in-time", True, False, 4, id="no-answer-in-time-and-it-landed"),
        pytest.param("code-17", True, False, 4, id="code-17-and-it-landed"),
        pytest.param("code-18", True, True, "outcome is unknown.*could not be read back", id="the-read-back-unavailable"),
    ],
)
async def test_a_create_is_read_back_before_it_is_ever_sent_again(
    catalog: _Catalog, monkeypatch: pytest.MonkeyPatch, answer: str, lands: bool, describe_unavailable: bool, expected: int | str
) -> None:
    """Whatever left the first create's outcome uncertain (a 503, whose Lance write may still land; code 18; no answer in
    time), the table is read back before any second create: one that stands gives its version, and one whose outcome is
    unknown and is not there, or could not be read, fails the run saying so, for a later publish under the same token
    and table id to converge with `exist_ok`."""
    monkeypatch.setattr(catalog_module, "CALL_TIMEOUT_S", 0.2)
    catalog.lands, catalog.describe_unavailable, catalog.version = lands, describe_unavailable, 4
    match answer:
        case "code-18":
            catalog.outcome_unknown = 1
        case "code-17":
            catalog.unavailable = 1
        case _:
            catalog.slow, catalog.slow_s = 1, 1.0
    publisher = CatalogPublisher(catalog.url, source="lake")

    async def publish() -> int:
        return await publisher.create_table("acme$published$t_1", _plan(), properties={}, run_id="0199a1b2c3d47e5f8a9b0c1d2e3f4a07", inputs=[])

    if isinstance(expected, int):
        assert await publish() == expected
    else:
        with pytest.raises(CommitOutcomeUnknownError, match=expected):
            await publish()
    assert len(catalog.calls) == 1, "a create was sent again before the table was read back"


@pytest.mark.asyncio
async def test_a_namespace_the_catalog_will_not_describe_refuses_the_publish_naming_it(catalog: _Catalog) -> None:
    """Whether the target requires a run is a check, and a check the catalog refused proves nothing: the publish fails
    closed, naming the namespace it could not read."""
    catalog.namespaces = {"acme": {}, "acme$published": {}}
    catalog.refused = {"acme$published"}

    with pytest.raises(PublishRefusal, match=r"does not let the workbench read namespace acme\$published"):
        await CatalogPublisher(catalog.url, source="lake").requires_run("acme$published")
