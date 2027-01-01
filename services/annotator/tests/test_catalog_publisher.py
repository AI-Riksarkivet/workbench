"""The concrete CatalogPublisher — the transport half of the publish saga.

`Publisher` is a Protocol precisely so the saga's orchestration tests need no catalog; these are the
tests for the OTHER side of that seam. Driven over a real socket at a create door that records each
request, because the publisher speaks through the stock Lance Namespace SDK, whose REST client is Rust:
what the catalog receives is observable only at a server. What is pinned is the CONTRACT this class
holds up to the saga:

- the first batch's write is the table's create, posting `mode=exist_ok` with its Arrow-IPC body under its
  `Idempotency-Key`, and naming its run and inputs.
- every call presents the workbench's own token of the moment and names the person the publish is for on
  `x-lance-originator`: the service authors every event the publish produces, so the header is the
  only place the human survives.
- a write the catalog does not take is sent again as it was, the same bytes under the same key, and only
  `WRITE_ATTEMPTS` times.

The whole publish over the catalog's real doors, a lost answer and a run cut short among them, is
`test_a_publish_lands_in_batches_and_resumes.py`.
"""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Awaitable, Callable, Iterator

import lance
import pyarrow as pa
import pytest
import uvicorn
from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from annotator.projects import lakehouse
from annotator.projects.lakehouse import CatalogPublisher
from annotator.projects.publish import PUBLISHED_LABELS_SCHEMA, PublishRefusal
from annotator.projects.saga import PublishRun
from tests.published import body_of
from tests.sjobod_doors import DoorLedger
from workbench.exceptions import ServiceUnavailableError


RUN = PublishRun(run_id="0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a07")
KEY = "6f1c3b9e-2d4a-5b8c-9e0f-1a2b3c4d5e6f"


def _body(rows: int = 1) -> bytes:
    return body_of(
        [
            dict.fromkeys(PUBLISHED_LABELS_SCHEMA.names)
            | {
                "project_id": "p1",
                "task_id": f"t{i}",
                "shape_type": "bbox",
                "polygon": [],
                "item_keys": [],
                "attributes": "{}",
                "links": "[]",
                "difficult": False,
            }
            for i in range(rows)
        ],
        {"annotation.row_count": str(rows)},
    )


class _Call(BaseModel):
    """What one create request carried to the catalog, its header names lower-cased."""

    table_id: str
    params: dict[str, str]
    headers: dict[str, str]
    body: bytes


class _Catalog:
    """A catalog whose create door records each request and answers ``version``, after refusing the first
    ``unavailable`` requests with the spec's 503 code 17 (ServiceUnavailable)."""

    def __init__(self) -> None:
        self.url = ""
        self.calls: list[_Call] = []
        self.version = 7
        self.unavailable = 0
        #: Each namespace the catalog holds, by its id, with its properties; any other is not found.
        self.namespaces: dict[str, dict[str, str]] = {}
        #: Namespaces the catalog refuses to describe to this caller (403, the spec's PermissionDenied).
        self.refused: set[str] = set()


@pytest.fixture
def catalog() -> Iterator[_Catalog]:
    door = _Catalog()
    app = FastAPI()
    ledger = DoorLedger()

    @app.middleware("http")
    async def held_to_the_declared_doors(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
        ledger.record(request.method, request.scope["raw_path"].decode("latin-1"), request.headers)
        return await call_next(request)

    @app.post("/v1/table/{table_id}/create")
    async def create(table_id: str, request: Request) -> JSONResponse:
        door.calls.append(_Call(table_id=table_id, params=dict(request.query_params), headers=dict(request.headers), body=await request.body()))
        if door.unavailable:
            door.unavailable -= 1
            return JSONResponse({"error": "the catalog is not taking writes", "code": 17}, status_code=503)
        return JSONResponse({"version": door.version})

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
    ledger.close()


@pytest.mark.asyncio
async def test_the_first_batch_is_the_tables_create_under_its_key_naming_its_run_and_inputs(catalog: _Catalog) -> None:
    catalog.version = 9
    publisher = CatalogPublisher(catalog.url, source="lake", session=lance.Session(), token=lambda: "svc-token", originator="alice")
    run = RUN.model_copy(update={"inputs": [("lake~acme$media$pages", 24), ("lake~acme$media$letters", 3)]})

    version = await publisher.write_batch("annotations$acme$vasa_0123456789ab", _body(rows=2), create=True, key=KEY, run=run)

    [call] = catalog.calls
    assert (version, call.table_id) == (9, "annotations$acme$vasa_0123456789ab")
    assert call.params["mode"] == "exist_ok", "a create that converges on the table this publish made RELIES on exist_ok"
    assert call.headers["idempotency-key"] == KEY
    named = (call.headers["x-sjobod-run-id"], call.headers["x-sjobod-job-namespace"], call.headers["x-sjobod-job"])
    assert named == (RUN.run_id, "annotator", "annotate.publish"), "the run's three headers ride together"
    assert json.loads(call.headers["x-sjobod-inputs"]) == [
        {"table": ["acme", "media", "pages"], "version": 24},
        {"table": ["acme", "media", "letters"], "version": 3},
    ]
    # The service's bearer authors the events, so the originator header is the only place the human survives.
    assert (call.headers["authorization"], call.headers["x-lance-originator"]) == ("Bearer svc-token", "alice")
    table = pa.ipc.open_stream(call.body).read_all()
    assert (table.schema.names, table.num_rows, table.schema.metadata) == (list(PUBLISHED_LABELS_SCHEMA.names), 2, {b"annotation.row_count": b"2"})


@pytest.mark.asyncio
async def test_a_write_names_no_input_where_its_items_captured_none(catalog: _Catalog) -> None:
    """§7.2: never fabricate an input; the run is still named, its three headers together."""
    await CatalogPublisher(catalog.url, source="lake", session=lance.Session()).write_batch("annotations$acme$t_1", _body(), create=True, key=KEY, run=RUN)

    headers = catalog.calls[0].headers
    assert ("x-sjobod-inputs" in headers, headers["x-sjobod-run-id"]) == (False, RUN.run_id)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("namespaces", "required"),
    [
        pytest.param({"acme": {}, "acme$published": {"sjobod.requires_run": "true"}}, True, id="the-target-declares-it"),
        pytest.param({"acme": {}, "acme$labels": {"sjobod.requires_run": "true"}, "acme$labels$mine": {}}, True, id="a-parent-declares-it"),
        pytest.param({"acme": {}}, False, id="the-target-does-not-exist"),
    ],
)
async def test_the_run_rule_is_read_off_every_namespace_on_the_targets_path(catalog: _Catalog, namespaces: dict[str, dict[str, str]], required: bool) -> None:
    """As the catalog judges a write: the rule binds every namespace beneath the one that declares it."""
    catalog.namespaces = namespaces
    target = max(namespaces, key=len) if required else "acme$published"

    assert await CatalogPublisher(catalog.url, source="lake", session=lance.Session()).requires_run(target) is required


@pytest.mark.asyncio
async def test_every_publish_call_presents_the_workbench_token_of_the_moment_and_names_the_person(catalog: _Catalog) -> None:
    """The workbench's own token as it is when each call is made, and the person the publish is for.

    The token client renews the workbench's client-credentials token before it expires, so a token taken once at
    construction would present an expired credential to every call after the first.
    """
    issued = iter(["token-1", "token-2"])
    publisher = CatalogPublisher(catalog.url, source="lake", session=lance.Session(), token=lambda: next(issued), originator="keycloak~gina")

    await publisher.write_batch("annotations$acme$labels_p1", _body(), create=True, key=KEY, run=RUN)
    await publisher.write_batch("annotations$acme$labels_p1", _body(), create=True, key=KEY, run=RUN)

    presented = [(call.headers["authorization"], call.headers["x-lance-originator"]) for call in catalog.calls]
    assert presented == [("Bearer token-1", "keycloak~gina"), ("Bearer token-2", "keycloak~gina")]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("unavailable", "outcome"),
    [
        pytest.param(lakehouse.WRITE_ATTEMPTS - 1, 7, id="taken-at-the-last-attempt"),
        pytest.param(lakehouse.WRITE_ATTEMPTS, "the catalog is unavailable", id="never-taken"),
    ],
)
async def test_a_write_the_catalog_does_not_take_is_sent_again_as_it_was(
    catalog: _Catalog, monkeypatch: pytest.MonkeyPatch, unavailable: int, outcome: int | str
) -> None:
    """A write answered 503 is sent again rather than failing the publish until the next sweep (pylance's REST client
    retries nothing itself), and only as it was: the same bytes under the same key, which the catalog answers with the
    first answer where the first landed. The attempts are bounded, and spending them fails the run with the catalog's
    unavailability rather than reporting a version the catalog never committed."""
    monkeypatch.setattr(lakehouse, "WRITE_BACKOFF_S", 0.0)
    catalog.unavailable = unavailable
    body = _body()

    async def write() -> int:
        return await CatalogPublisher(catalog.url, source="lake", session=lance.Session()).write_batch(
            "annotations$acme$t_1", body, create=True, key=KEY, run=RUN
        )

    if isinstance(outcome, int):
        assert await write() == outcome
    else:
        with pytest.raises(ServiceUnavailableError, match=outcome):
            await write()
    assert {(call.headers["idempotency-key"], call.body) for call in catalog.calls} == {(KEY, body)}
    assert len(catalog.calls) == lakehouse.WRITE_ATTEMPTS


@pytest.mark.asyncio
async def test_a_namespace_the_catalog_will_not_describe_refuses_the_publish_naming_it(catalog: _Catalog) -> None:
    """Whether the target requires a run is a check, and a check the catalog refused proves nothing: the publish fails
    closed, naming the namespace it could not read."""
    catalog.namespaces = {"acme": {}, "acme$published": {}}
    catalog.refused = {"acme$published"}

    with pytest.raises(PublishRefusal, match=r"The workbench may not read acme\$published"):
        await CatalogPublisher(catalog.url, source="lake", session=lance.Session()).requires_run("acme$published")
