"""A lakehouse that keeps the parts of Sjöbod's published contract a publish relies on, over a real directory catalog.

The catalog's REST doors are pylance's own (`lance.namespace.RestAdapter` over lance-namespace's ``dir`` catalog, what a
stock ``RestNamespace`` speaks), so every row is written and read by real pylance. In front of them, on a real socket,
:class:`StandInLakehouse` keeps what Sjöbod adds and the adapter lacks (`docs/sjobod/catalog-openapi.json`):

- the ``Idempotency-Key`` of the keyed doors a publish writes through (a namespace's create, a table's create and its
  insert), as Sjöbod keeps it (`api/idempotency.py`, `services/idempotency_records.py` at `c9ccb8bc0`): under the caller's
  subject; a resend of the same request (its digest over the body bytes, the query and the run headers) on the same door
  and object is answered with the first answer and applies nothing; the key sent with another request, door or object
  is refused 400 (code 13); a resend while the first is unanswered and inside its 60 s lease is refused 409 (code 14)
  with ``Retry-After``, and one after the lease is answered from what the first committed, or runs where it committed
  nothing; a record older than the key's lifetime is gone, and a resend under it runs as a new request;
- the version a write committed, in its answer (the adapter answers none);
- ``sjobod.uuid`` on a table's describe, which a table dropped and made again under its name does not share;
- ``managed_versioning`` on a table's describe, as Sjöbod answers it (`catalog/api/v1/endpoints/tables.py` at `dfbcf625e`),
  so a stock client commits what it writes itself (an index, a ``write_dataset``) through ``version/create``, which the
  adapter serves;
- the provenance of each version a write made, as its run and inputs named it (`GET /management/v1/table/{id}/provenance`),
  and the tables written from one, as those inputs link them (``.../downstream``);
  a create that kept an existing table commits nothing and is recorded nowhere;
- what the caller may do on a table (`POST /management/v1/table/{id}/access/my-permissions`), from the tables a test
  says the writer may not read.

A test can hold every listing (ListNamespaces and ListTables), or those of the callers it names by bearer, or those on
the paths it names, until it lets them go, as a catalog that takes a listing and does not answer it, and count how many are held at once; a listing keeps
the hold it met, so a test can let the next listings through while the held ones stay held. It can hold every
DescribeTable the same way, and tells each change of how many requests are held through a condition a test waits on. It can lose the answer of a write that applied (answered 500 code 18, which pylance reports as an outcome it cannot
tell), refuse every write past a count (503 code 17, applying nothing), so a publish can be cut short anywhere, and
refuse every request on a door with a reason (400 code 13, applying nothing), as Sjöbod's write judge refuses a write and
its commit judge a stock client's ``version/create`` it was not checked against.

Every request it serves is held to the doors and headers `docs/sjobod/used-doors.json` declares (`tests.sjobod_doors`): one
outside them fails the test when the stand-in closes.

Given a cluster's ServiceAccount issuer (`tests.identity.ServiceAccountIssuer`), it admits a caller as Sjöbod admits a
service (`catalog/api/security.py` at Sjöbod `17734e3b9`): a bearer that issuer signed for the catalog's audience
(`sjobod-catalog`), unexpired and minted for no longer than an hour, is the principal
`kubernetes~system:serviceaccount:<ns>:<sa>`; any other bearer, a client's token from an identity provider among them,
and a request with none, is refused 401 before it reaches a door. Without one it checks no bearer. It vends no
credential: that is read back on the development estate's live run.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import os
import re
import threading
import time
import uuid
from collections.abc import Awaitable, Callable, Generator
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import unquote

import httpx
import jwt
import lance
import uvicorn
from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse
from lance.namespace import RestAdapter
from lance_namespace import DescribeNamespaceRequest
from pydantic import BaseModel, Field

from tests.identity import LAKEHOUSE_SA_AUDIENCE, ServiceAccountIssuer, ServiceAccountRefusedError
from tests.sjobod_doors import DoorLedger
from workbench.governed.token_exchange import ServiceToken
from workbench.lancekit.catalog import connect_catalog
from workbench.lancekit.registry import TABLE_UUID_PROPERTY


#: The doors a write goes through that take a key, by the last segment of their path.
KEYED_DOORS = {("namespace", "create"), ("table", "create"), ("table", "insert")}
#: A listing's path: a namespace's ListNamespaces or ListTables (`docs/sjobod/catalog-openapi.json`).
LISTING = re.compile(r"/v1/namespace/[^/]+/(table/)?list")
#: A table's DescribeTable.
DESCRIBE = re.compile(r"/v1/table/[^/]+/describe")


class Write(BaseModel):
    """One request a keyed door received."""

    #: ``<kind>/<door>``: ``namespace/create``, ``table/create`` or ``table/insert``.
    door: str
    object_id: str
    key: str | None
    digest: str
    #: Whether it applied (reached the catalog), rather than being replayed or refused.
    applied: bool


class Input(BaseModel):
    """One table a write's run named as read (`x-sjobod-inputs`)."""

    table: list[str]
    version: int


class Provenance(BaseModel):
    """What a version's commit named."""

    table: str
    version: int
    run_id: str | None
    job_namespace: str | None
    job: str | None
    inputs: list[Input] = Field(default_factory=list)
    author: str | None = None


class _Kept(BaseModel):
    """A key's record, as Sjöbod keeps it under (caller, key): the door and object it is bound to, the request's digest,
    and the answer once there is one."""

    door: str
    object_id: str
    digest: str
    claimed_at: float
    #: When the record was last written, from which its lifetime runs.
    written_at: float
    status: int | None = None
    body: bytes = b""
    #: What the attempt's write committed and answered, kept as soon as it landed, before its answer is given: what a
    #: takeover after the lease is answered from, as Sjöbod answers a row write's takeover from the commit its key stamped.
    landed_status: int | None = None
    landed_body: bytes = b""


#: The run headers Sjöbod's digest of a keyed request covers besides its body and query (`api/idempotency.py`
#: `_DIGESTED_HEADERS` at `28ac5c505`).
DIGESTED_HEADERS = ("x-sjobod-run-id", "x-sjobod-job-namespace", "x-sjobod-job", "x-sjobod-inputs")


def request_digest(body: bytes, *, query: list[tuple[str, str]], headers: dict[str, str]) -> str:
    """Sjöbod's digest of a keyed request (`api/idempotency.py` `request_digest` at `28ac5c505`): the sorted compact JSON of
    every query parameter and each run header present, a newline, then the body's bytes."""
    pairs = sorted([["query", name, value] for name, value in query] + [["header", name, headers[name]] for name in DIGESTED_HEADERS if name in headers])
    digest = hashlib.sha256(json.dumps(pairs, separators=(",", ":"), ensure_ascii=False).encode())
    digest.update(b"\n")
    digest.update(body)
    return digest.hexdigest()


def caller_scope(authorization: str | None) -> str:
    """The scope a caller's keys live under: Sjöbod's is a hash of the verified subject, so the stand-in reads the subject
    off the bearer (unverified, as it verifies nothing), and a caller with none is the one anonymous scope."""
    if not authorization:
        return "anonymous"
    token = authorization.removeprefix("Bearer ")
    try:
        subject = str(jwt.decode(token, options={"verify_signature": False}).get("sub"))
    except jwt.PyJWTError:
        subject = token
    return hashlib.blake2s(subject.encode(), digest_size=8).hexdigest()


def _identity(location: str | None) -> dict[str, str]:
    """The table at ``location`` by its uuid, kept in its own directory, so it goes with the table when it is dropped;
    nothing for a table declared and never written."""
    root = Path((location or "").removeprefix("file://"))
    if not location or not root.is_dir():
        return {}
    kept = root / "_stand_in_uuid"
    if not kept.exists():
        made = root / f"_stand_in_uuid.{uuid.uuid4().hex}"
        made.write_text(str(uuid.uuid4()))
        # The first of two describes at once names it; the other reads that.
        with contextlib.suppress(FileExistsError):
            os.link(made, kept)
        made.unlink()
    return {TABLE_UUID_PROPERTY: kept.read_text()}


class StandInLakehouse:
    """The stand-in's state and its fault switches; :func:`stand_in_lakehouse` serves it."""

    def __init__(self, root: Path, accounts: ServiceAccountIssuer | None = None) -> None:
        self.root = root
        self.url = ""
        self._accounts = accounts
        #: The principal each request was admitted as, in order, while a ServiceAccount issuer is given.
        self.principals: list[str] = []
        #: The directory catalog's own REST door behind the stand-in's: a test arranges and reads back through it, as the
        #: lakehouse's own operator would, outside the doors a caller is held to.
        self.inside = ""
        self.writes: list[Write] = []
        self.provenance: dict[tuple[str, int], Provenance] = {}
        #: The status the commit log (``history``) answers instead of its rows, and the bearer each ask of it carried.
        self.log_refused: int | None = None
        self.log_bearers: list[str | None] = []
        #: The status the lineage (``downstream``) answers instead of its tables, and the table each ask of it named.
        self.lineage_refused: int | None = None
        self.lineage_asked: list[str] = []
        #: The ``Authorization`` every catalog request carried, in order (none is checked).
        self.bearers: list[str | None] = []
        #: Tables (catalog ids) the caller may not read.
        self.unreadable: set[str] = set()
        #: Tables (catalog ids) only these people may read, by the subject of the token they present.
        self.read_by: dict[str, set[str]] = {}
        #: Tables (catalog ids) held in another store: the location and storage options each is described with.
        self.elsewhere: dict[str, tuple[str, dict[str, str]]] = {}
        #: How many of the next writes on each door (``table/create``, ``table/insert``) apply and have their answer lost.
        self.lose_answers: dict[str, int] = {}
        #: Refuse every write to a table once this many have applied.
        self.refuse_after: int | None = None
        #: How many of the next writes on each door apply and then hold their answer, and for how many seconds: their
        #: key stays in flight meanwhile, so a resend under it is answered 409 code 14.
        self.slow_answers: dict[str, tuple[int, float]] = {}
        #: How many of the next writes on each door hold, before they apply, for how many seconds: their key is claimed and
        #: nothing is written meanwhile, so a resend under it is answered 409 code 14 and finds nothing applied yet.
        self.slow_requests: dict[str, tuple[int, float]] = {}
        #: How many of the next writes on each door hold, for how many seconds, and are then refused 503 code 17 having
        #: applied nothing: a request the catalog took and could not serve.
        self.held_refusals: dict[str, tuple[int, float]] = {}
        #: The reason each door (``table/create``, ``table/insert``, ``version/create``) refuses every request with, 400
        #: code 13, applying nothing.
        self.refusals: dict[str, str] = {}
        #: The refusals the next requests on each door (``namespace/create``, ...) are answered with, in order, each its
        #: status and code, applying nothing: as Sjöbod answers a create under a warehouse that does not stand yet (404 code
        #: 1, its names absent) or by a caller not yet granted there (403 code 15).
        self.refused_next: dict[str, list[tuple[int, int]]] = {}
        #: How many of the next writes on each door are cut short, their key left claimed, and whether they applied first:
        #: a resend is answered 409 code 14 for as long as the lease holds. The 500 code 18 each is answered with stands in
        #: for the answer that never comes, which a caller judges the same, so that no test waits out a timeout.
        self.cut_short: dict[str, tuple[int, bool]] = {}
        #: Sjöbod's lease on an unanswered claim (60 s) and a key record's lifetime (`LANCE_IDEMPOTENCY_LIFETIME_SECONDS`,
        #: 86,400 s by default), each at `c9ccb8bc0`. What a request cut short left is settled after a lease of its own, 15
        #: minutes (`services/request_lease.py`), and a key whose outcome cannot be known is never let go: a test sets those.
        self.key_lease_s = 60.0
        self.key_lifetime_s = 86_400.0
        #: Seconds added to the stand-in's clock, so a test can let a key's lifetime pass.
        self.clock_offset = 0.0
        self._keys: dict[tuple[str, str], _Kept] = {}
        #: Every request on a door or with a context header `docs/sjobod/used-doors.json` does not declare.
        self.doors = DoorLedger()
        #: While set, every listing waits for it to be set before it is answered: what a test lets go by setting it. A
        #: listing waits on the one it met, so setting this back to ``None`` lets the next ones through and holds the rest.
        self.hold_listings: threading.Event | None = None
        #: The bearers whose listings are held; ``None`` holds everyone's.
        self.held_bearers: set[str] | None = None
        #: The listing paths that are held (as the request names them, decoded); ``None`` holds every listing.
        self.held_paths: re.Pattern[str] | None = None
        #: While set, every DescribeTable waits for it to be set before it is answered, as a held listing does.
        self.hold_describes: threading.Event | None = None
        #: While set, every call waits for it to be set before it is answered, as a held listing does.
        self.hold_calls: threading.Event | None = None
        #: How many of the next DescribeTables are answered 503, as by a catalog away for a moment.
        self.describes_unavailable = 0
        #: How many of the next listings of a namespace's tables answer that the catalog is not answering.
        self.listings_unavailable = 0
        #: How many requests are held now, and the most that ever were at once, told through :attr:`held_changed`.
        self.held_now = 0
        self.held_most = 0
        self.held_changed = threading.Condition()

    def projected(self, account: str, at: Path) -> ServiceToken:
        """The token file the cluster projects into ``account``'s pod at ``at``, for the catalog's audience, as the pod
        reads it."""
        if self._accounts is None:
            raise TypeError("a stand-in that admits every caller has no ServiceAccount issuer to project a token from")
        return ServiceToken(path=self._accounts.project(at, account, audience=LAKEHOUSE_SA_AUDIENCE))

    def applied(self, door: str | None = None) -> list[Write]:
        """The writes that reached the catalog, on ``door`` or on any."""
        return [w for w in self.writes if w.applied and (door is None or w.door == door)]

    def table(self, table_id: str) -> lance.LanceDataset:
        """A table as stock pylance reads it through the catalog's doors."""
        return lance.dataset(namespace_client=connect_catalog(self.inside, token=None), table_id=table_id.split("$"))

    def _version(self, table_id: str) -> int | None:
        try:
            return lance.dataset(namespace_client=connect_catalog(self.inside, token=None), table_id=table_id.split("$")).version
        except Exception:  # noqa: BLE001 - any failure to open is "no table there"
            return None

    def _namespace_exists(self, namespace_id: str) -> bool:
        try:
            connect_catalog(self.inside, token=None).describe_namespace(DescribeNamespaceRequest(id=namespace_id.split("$")))
        except Exception:  # noqa: BLE001 - any failure to describe is "no namespace there"
            return False
        return True

    def _hides(self, table_id: str, authorization: str | None) -> bool:
        """Whether the caller may not read ``table_id``."""
        if (readers := self.read_by.get(table_id)) is None:
            return table_id in self.unreadable
        token = (authorization or "").removeprefix("Bearer ")
        return not token or str(jwt.decode(token, options={"verify_signature": False}).get("sub")) not in readers

    def _admits(self, authorization: str | None) -> JSONResponse | None:
        """``None`` when the caller is admitted; the catalog's 401 when a ServiceAccount issuer is given and the bearer is
        not a token it signed for the catalog's audience."""
        if self._accounts is None:
            return None
        bearer = (authorization or "").removeprefix("Bearer ")
        try:
            self.principals.append(self._accounts.verify(bearer, audience=LAKEHOUSE_SA_AUDIENCE))
        except ServiceAccountRefusedError as exc:
            return JSONResponse({"error": f"Invalid or expired token: {exc}", "code": 3}, status_code=401)
        return None

    def _app(self) -> FastAPI:
        app = FastAPI()
        lakehouse = self

        @app.middleware("http")
        async def authenticate(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
            lakehouse.doors.record(request.method, request.scope["raw_path"].decode("latin-1"), request.headers)
            refused = lakehouse._admits(request.headers.get("authorization"))
            if refused is not None:
                return refused
            hold, bearers, paths = lakehouse.hold_listings, lakehouse.held_bearers, lakehouse.held_paths
            bearer = (request.headers.get("authorization") or "").removeprefix("Bearer ")
            path = request.url.path
            if hold is not None and LISTING.fullmatch(path) and (bearers is None or bearer in bearers) and (paths is None or paths.fullmatch(path)):
                await lakehouse._held(hold)
            if (describes := lakehouse.hold_describes) is not None and DESCRIBE.fullmatch(path):
                await lakehouse._held(describes)
            if (calls := lakehouse.hold_calls) is not None:
                await lakehouse._held(calls)
            if lakehouse.describes_unavailable > 0 and DESCRIBE.fullmatch(path):
                lakehouse.describes_unavailable -= 1
                return JSONResponse({"error": "the catalog is not answering", "code": 17}, status_code=503)
            if lakehouse.listings_unavailable > 0 and LISTING.fullmatch(path):
                lakehouse.listings_unavailable -= 1
                return JSONResponse({"error": "the catalog is not answering", "code": 17}, status_code=503)
            return await call_next(request)

        @app.post("/management/v1/table/{table_id}/access/my-permissions")
        async def permissions(table_id: str) -> JSONResponse:
            return JSONResponse({"object": f"table:{table_id}", "subject": "stand-in", "permissions": {"can_read_data": table_id not in lakehouse.unreadable}})

        @app.get("/management/v1/table/{table_id}/provenance")
        async def provenance(table_id: str, version: int) -> JSONResponse:
            held = lakehouse.provenance.get((table_id, version))
            if held is None:
                return JSONResponse({"error": f"no commit of version {version} of {table_id} is recorded", "code": 11}, status_code=404)
            return JSONResponse(
                {
                    "table": table_id,
                    "uuid": f"uuid-{table_id}",
                    "version": version,
                    "operation": "create_table" if version == 1 else "insert",
                    "committed_at": "2026-11-30T00:00:00Z",
                    "run_id": held.run_id,
                    "job_namespace": held.job_namespace,
                    "job": held.job,
                    "inputs": [
                        {"uuid": f"uuid-{'$'.join(entry.table)}", "name": "$".join(entry.table), "standing": True, "version": entry.version}
                        for entry in held.inputs
                    ],
                    "complete": True,
                }
            )

        @app.get("/management/v1/table/{table_id}/history")
        async def history(request: Request, table_id: str, limit: int = 50, page_token: str | None = None) -> JSONResponse:
            """The table's commit log, newest first: Lance's own versions, each with what :attr:`provenance` holds of it."""
            lakehouse.log_bearers.append(request.headers.get("authorization"))
            if lakehouse.log_refused is not None:
                return JSONResponse({"error": "the commit log is not answered", "code": 17}, status_code=lakehouse.log_refused)
            ds = lakehouse.table(table_id)
            numbers = [v["version"] for v in ds.versions(descending=True) if page_token is None or v["version"] < int(page_token)]
            rows: list[dict[str, object]] = []
            for number in numbers[:limit]:
                transaction = ds.read_transaction(number)
                held = lakehouse.provenance.get((table_id, number))
                row = {"version": number, "timestamp": "2026-11-30T00:00:00", "operation": type(transaction.operation).__name__ if transaction else None}
                if transaction and isinstance(transaction.operation, lance.LanceOperation.CreateIndex):
                    # Sjöbod answers a list of an operation's details as its length (HistoryRow).
                    row |= {"new_indices": len(transaction.operation.new_indices), "removed_indices": len(transaction.operation.removed_indices)}
                if held is not None:
                    row |= {"author": held.author, "run_id": held.run_id, "job_namespace": held.job_namespace, "job": held.job}
                rows.append({name: value for name, value in row.items() if value is not None})
            return JSONResponse({"table": table_id, "versions": rows, **({"page_token": str(numbers[limit - 1])} if len(numbers) > limit else {})})

        @app.get("/management/v1/table/{table_id}/downstream")
        async def downstream(table_id: str, depth: int = 20) -> JSONResponse:
            """The tables :attr:`provenance` says were written from ``table_id``, one link deep: one the caller may not read is
            left out with its link, and ``complete`` is false for it, as Sjöbod answers (`docs/sjobod/catalog-openapi.json`)."""
            lakehouse.lineage_asked.append(table_id)
            if lakehouse.lineage_refused is not None:
                return JSONResponse({"error": "the lineage is not answered", "code": 17}, status_code=lakehouse.lineage_refused)
            written: dict[str, int] = {}
            for (table, version), held in lakehouse.provenance.items():
                if any("$".join(entry.table) == table_id for entry in held.inputs):
                    written[table] = max(version, written.get(table, 0))
            seen = {table: version for table, version in written.items() if table not in lakehouse.unreadable}
            return JSONResponse(
                {
                    "table": table_id,
                    "uuid": f"uuid-{table_id}",
                    "direction": "downstream",
                    "depth": depth,
                    "tables": [
                        {"uuid": f"uuid-{table}", "name": table, "standing": lakehouse._version(table) is not None, "depth": 1, "via_hidden": False}
                        for table in seen
                    ],
                    "links": [
                        {"input": f"uuid-{table_id}", "output": f"uuid-{table}", "first_declared_at": "2026-11-30T00:00:00Z", "commit": None} for table in seen
                    ],
                    "complete": len(seen) == len(written),
                }
            )

        @app.api_route("/v1/{kind}/{object_id}/{door}", methods=["GET", "POST"])
        async def door(kind: str, object_id: str, door: str, request: Request) -> Response:
            body = await request.body()
            lakehouse.bearers.append(request.headers.get("authorization"))
            if (kind, door) == ("table", "describe") and lakehouse._hides(object_id, request.headers.get("authorization")):
                return JSONResponse({"error": f"can_get_metadata required on table:{object_id}", "code": 15}, status_code=403)
            if queued := lakehouse.refused_next.get(f"{kind}/{door}"):
                status, code = queued.pop(0)
                return JSONResponse({"error": f"{kind}/{door} of {object_id} refused: not in place yet", "code": code}, status_code=status)
            if request.method == "POST" and (kind, door) in KEYED_DOORS:
                return await lakehouse._keyed(kind, object_id, door, request, body)
            return await lakehouse._forward(request, body)

        @app.post("/v1/table/{table_id}/version/create")
        async def create_version(table_id: str, request: Request) -> Response:
            """A stock client's commit of a version it staged, as the directory catalog takes it, or refused."""
            lakehouse.bearers.append(request.headers.get("authorization"))
            if (reason := lakehouse.refusals.get("version/create")) is not None:
                return JSONResponse({"error": f"version/create of {table_id} refused: {reason}", "code": 13}, status_code=400)
            return await lakehouse._forward(request, await request.body())

        @app.api_route("/v1/{path:path}", methods=["GET", "POST"])
        async def other(request: Request) -> Response:
            """Every other door of the catalog's, as the directory catalog answers it (a listing, a describe)."""
            lakehouse.bearers.append(request.headers.get("authorization"))
            return await lakehouse._forward(request, await request.body())

        return app

    async def _held(self, release: threading.Event) -> None:
        with self.held_changed:
            self.held_now += 1
            self.held_most = max(self.held_most, self.held_now)
            self.held_changed.notify_all()
        try:
            await asyncio.to_thread(release.wait)
        finally:
            with self.held_changed:
                self.held_now -= 1
                self.held_changed.notify_all()

    async def _forward(self, request: Request, body: bytes) -> Response:
        """``request`` as the directory catalog answers it, a table's describe naming its versions managed by the catalog."""
        async with httpx.AsyncClient(timeout=60) as http:
            answer = await http.request(
                request.method,
                f"{self.inside}{request.url.path}",
                params=request.query_params,
                content=body,
                headers={k: v for k, v in request.headers.items() if k.lower() == "content-type"},
            )
        if re.fullmatch(r"/v1/table/[^/]+/describe", request.url.path) and answer.status_code == 200:
            described = answer.json()
            if (held := self.elsewhere.get(unquote(request.url.path.split("/")[3]))) is not None:
                # Its versions are its store's own.
                return JSONResponse({**described, "location": held[0], "storage_options": held[1]})
            properties = {**(described.get("properties") or {}), **_identity(described.get("location"))}
            return JSONResponse({**described, "properties": properties, "managed_versioning": True})
        return Response(answer.content, status_code=answer.status_code, media_type=answer.headers.get("content-type"))

    def _now(self) -> float:
        return time.monotonic() + self.clock_offset

    async def _keyed(self, kind: str, object_id: str, door: str, request: Request, body: bytes) -> Response:
        key = request.headers.get("idempotency-key")
        digest = request_digest(body, query=list(request.query_params.multi_items()), headers={k.lower(): v for k, v in request.headers.items()})
        where = f"{kind}/{door}"
        record = (caller_scope(request.headers.get("authorization")), key) if key is not None else None
        now = self._now()
        if record is not None and (kept := self._keys.get(record)) is not None and now - kept.written_at > self.key_lifetime_s:
            del self._keys[record]
        if record is not None and (kept := self._keys.get(record)) is not None:
            self.writes.append(Write(door=where, object_id=object_id, key=key, digest=digest, applied=False))
            if (kept.door, kept.object_id) != (where, object_id) or kept.digest != digest:
                return JSONResponse({"error": f"idempotency key {key} was used for a different request", "code": 13}, status_code=400)
            if kept.status is not None:
                return Response(kept.body, status_code=kept.status, media_type="application/json")
            if now - kept.claimed_at < self.key_lease_s:
                return JSONResponse(
                    {"error": f"idempotency key {key!r} is held by an attempt that has not finished", "code": 14}, status_code=409, headers={"Retry-After": "5"}
                )
            if kept.landed_status is not None:
                return Response(kept.landed_body, status_code=kept.landed_status, media_type="application/json")
            del self._keys[record]
        if (reason := self.refusals.get(where)) is not None:
            self.writes.append(Write(door=where, object_id=object_id, key=key, digest=digest, applied=False))
            return JSONResponse({"error": f"{where} of {object_id} refused: {reason}", "code": 13}, status_code=400)
        if self.refuse_after is not None and kind == "table" and len(self.applied("table/create") + self.applied("table/insert")) >= self.refuse_after:
            self.writes.append(Write(door=where, object_id=object_id, key=key, digest=digest, applied=False))
            return JSONResponse({"error": "the catalog is not taking writes", "code": 17}, status_code=503)
        if record is not None:
            self._keys[record] = _Kept(door=where, object_id=object_id, digest=digest, claimed_at=now, written_at=now)
        if where == "table/create" and not self._namespace_exists(object_id.rpartition("$")[0]):
            # The directory catalog makes a table's directory whatever its namespace; Sjöbod refuses a create in none.
            self.writes.append(Write(door=where, object_id=object_id, key=key, digest=digest, applied=False))
            return JSONResponse({"error": f"namespace {object_id.rpartition('$')[0]} not found", "code": 1}, status_code=404)
        if (refused := self.held_refusals.get(where)) is not None and refused[0] > 0:
            self.held_refusals[where] = (refused[0] - 1, refused[1])
            await asyncio.sleep(refused[1])
            self.writes.append(Write(door=where, object_id=object_id, key=key, digest=digest, applied=False))
            return JSONResponse({"error": "the catalog could not take the write", "code": 17}, status_code=503)
        cut, applies = self.cut_short.get(where, (0, True))
        if cut:
            self.cut_short[where] = (cut - 1, applies)
            if not applies:
                self.writes.append(Write(door=where, object_id=object_id, key=key, digest=digest, applied=False))
                return JSONResponse({"error": "the commit's outcome is unknown", "code": 18}, status_code=500)
        if (held := self.slow_requests.get(where)) is not None and held[0] > 0:
            self.slow_requests[where] = (held[0] - 1, held[1])
            await asyncio.sleep(held[1])
        before = self._version(object_id) if kind == "table" else None
        answer = await self._forward(request, body)
        self.writes.append(Write(door=where, object_id=object_id, key=key, digest=digest, applied=True))
        content = bytes(answer.body)
        if kind == "table" and 200 <= answer.status_code < 300:
            after = self._version(object_id)
            content = json.dumps({**json.loads(content or b"{}"), "version": after}).encode()
            if after is not None and after != before:
                self.provenance[(object_id, after)] = Provenance(
                    table=object_id,
                    version=after,
                    run_id=request.headers.get("x-sjobod-run-id"),
                    job_namespace=request.headers.get("x-sjobod-job-namespace"),
                    job=request.headers.get("x-sjobod-job"),
                    inputs=[Input.model_validate(entry) for entry in json.loads(request.headers.get("x-sjobod-inputs") or "[]")],
                )
        if record is not None:
            self._keys[record] = self._keys[record].model_copy(update={"landed_status": answer.status_code, "landed_body": content})
        if cut:
            return JSONResponse({"error": "the commit's outcome is unknown", "code": 18}, status_code=500)
        if (slow := self.slow_answers.get(where)) is not None and slow[0] > 0:
            self.slow_answers[where] = (slow[0] - 1, slow[1])
            await asyncio.sleep(slow[1])
        if record is not None:
            self._keys[record] = self._keys[record].model_copy(update={"status": answer.status_code, "body": content, "written_at": self._now()})
        if self.lose_answers.get(where, 0) > 0:
            self.lose_answers[where] -= 1
            return JSONResponse({"error": "the commit's outcome is unknown", "code": 18}, status_code=500)
        return Response(content, status_code=answer.status_code, media_type="application/json")


@contextmanager
def stand_in_lakehouse(root: Path, accounts: ServiceAccountIssuer | None = None) -> Generator[StandInLakehouse]:
    """Serve a stand-in lakehouse over a directory catalog at ``root`` on the loopback, until the block ends, admitting
    only ``accounts``' ServiceAccount tokens for the catalog's audience when it is given."""
    lakehouse = StandInLakehouse(root, accounts)
    with RestAdapter("dir", {"root": str(root)}, port=0) as adapter:
        lakehouse.inside = f"http://127.0.0.1:{adapter.port}"
        server = uvicorn.Server(uvicorn.Config(lakehouse._app(), host="127.0.0.1", port=0, log_level="warning"))
        thread = threading.Thread(target=server.run, daemon=True)
        thread.start()
        deadline = time.monotonic() + 10
        while not server.started:
            if not thread.is_alive() or time.monotonic() > deadline:
                raise RuntimeError("the stand-in lakehouse did not start")
            time.sleep(0.01)
        lakehouse.url = f"http://127.0.0.1:{server.servers[0].sockets[0].getsockname()[1]}"
        try:
            yield lakehouse
        finally:
            server.should_exit = True
            thread.join(timeout=10)
    lakehouse.doors.close()
