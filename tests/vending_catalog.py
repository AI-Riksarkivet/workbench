"""A catalog that vends each caller its own store credential, and a store that admits only the credentials it was given.

The media plane's zero-trust claims are about what crosses two wires: the bearer and trace context a REST catalog
receives, and the access key an object store receives. pylance's REST and S3 clients are Rust, so both are observed at a
server on a real socket:

- :class:`VendingCatalog` answers ListTables and DescribeTable for one table, vending per bearer the storage options its
  test configured (or refusing the bearer, or failing), and records each request's operation, bearer and ``traceparent``.
- :class:`KeyedStore` is a moto S3 server behind a proxy that reads the access key off each request's signature, records
  it, and refuses every key but the admitted ones with 403, as a store refuses a credential it never issued.
"""

from __future__ import annotations

import http.server
import json
import re
import threading
import urllib.error
import urllib.request
import uuid
from collections.abc import Collection, Generator, MutableMapping
from contextlib import contextmanager
from typing import Any, Literal

import boto3
import lance
import pyarrow as pa
from moto.server import ThreadedMotoServer

from tests.sjobod_doors import DoorLedger


BUCKET = "media-bucket"
#: The store's region; any value a SigV4 signature can name.
REGION = "us-east-1"
#: How long a read of one file alone is held, for a reader that never asks for another beside it.
BESIDE_SECONDS = 2.0


class KeyedStore:
    """An S3 endpoint that serves moto's objects to the admitted access keys only, recording every key it is sent."""

    def __init__(self, moto_url: str, admitted: Collection[str | None]) -> None:
        #: The keys served; ``None`` among them, a request nobody signed.
        self.admitted = set(admitted)
        self.keys: list[str | None] = []
        #: The path of every request, so a test can say which objects were asked for.
        self.paths: list[str] = []
        #: The bytes of every object body it answered.
        self.answered = 0
        #: Whether each read of a data file is held until another file is read beside it, and whether any two were: a reader
        #: that takes one file after another is let go after :data:`BESIDE_SECONDS`, so it ends and the test says so.
        self.holds_until_beside = False
        self.read_beside = False
        self._reading: set[str] = set()
        self._changed = threading.Condition()
        store = self

        class _Handler(http.server.BaseHTTPRequestHandler):
            def _serve(self) -> None:
                signature = re.search(r"Credential=([^/]+)/", self.headers.get("Authorization") or "")
                key = signature.group(1) if signature else None
                store.keys.append(key)
                store.paths.append(self.path)
                length = int(self.headers.get("content-length") or 0)
                body = self.rfile.read(length) if length else None
                if key not in store.admitted:
                    self._answer(403, b"<Error><Code>InvalidAccessKeyId</Code></Error>", {})
                    return
                if store.holds_until_beside and self.command == "GET" and "/data/" in self.path:
                    store._hold(self.path)
                forwarded = {k: v for k, v in self.headers.items() if k.lower() in ("range", "content-type")}
                request = urllib.request.Request(moto_url + self.path, data=body, method=self.command, headers=forwarded)
                try:
                    with urllib.request.urlopen(request) as answer:  # noqa: S310 - the test's own moto server
                        self._answer(answer.status, answer.read(), dict(answer.headers))
                except urllib.error.HTTPError as refused:
                    self._answer(refused.code, refused.read(), dict(refused.headers))

            def _answer(self, status: int, data: bytes, headers: dict[str, str]) -> None:
                self.send_response(status)
                for name, value in headers.items():
                    if name.lower() not in ("content-length", "transfer-encoding", "connection", "date", "server"):
                        self.send_header(name, value)
                # A HEAD's answer names the size of the object it carries none of.
                named = next((value for name, value in headers.items() if name.lower() == "content-length"), "0")
                size = named if self.command == "HEAD" else str(len(data))
                self.send_header("content-length", size)
                self.end_headers()
                if self.command != "HEAD":
                    store.answered += len(data)
                    self.wfile.write(data)

            # A PUT is what the machine's metadata service is asked with, where a test names this server as it.
            do_GET = do_HEAD = do_PUT = _serve

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002 - the stdlib's parameter name
                return None

        self._server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"
        threading.Thread(target=self._server.serve_forever, daemon=True).start()

    def _hold(self, path: str) -> None:
        with self._changed:
            self._reading.add(path)
            self.read_beside = self.read_beside or len(self._reading) > 1
            self._changed.notify_all()
            self._changed.wait_for(lambda: self.read_beside, timeout=BESIDE_SECONDS)
            self._reading.discard(path)

    def close(self) -> None:
        self._server.shutdown()


def vend(store_url: str, access_key: str, **extra: str) -> dict[str, str]:
    """The storage options a catalog vends for ``access_key`` on ``store_url``, with no retries, so a refusal is final."""
    return {
        "aws_access_key_id": access_key,
        "aws_secret_access_key": f"secret-of-{access_key}",
        "aws_endpoint": store_url,
        "aws_region": REGION,
        "allow_http": "true",
        "client_max_retries": "0",
        **extra,
    }


@contextmanager
def keyed_store(
    admitted: Collection[str | None],
    table: pa.Table,
    *,
    external: bool = False,
    indexed: str | None = None,
    index: Literal["INVERTED", "BTREE"] = "INVERTED",
    rows_per_file: int = 1024 * 1024,
) -> Generator[tuple[KeyedStore, str]]:
    """A :class:`KeyedStore` holding ``table`` at ``s3://media-bucket/<uuid>/chunks.lance``; yields the store and that location.
    ``indexed`` names a column of it to index, in an ``index`` of that kind, and each ``rows_per_file`` rows are a file of their own.
    ``external`` lets a blob of ``table`` name an object by URI outside any registered base (`lance_docs/lance/guide/blob.md`)."""
    moto = ThreadedMotoServer(ip_address="127.0.0.1", port=0, verbose=False)
    moto.start()
    host, port = moto.get_host_and_port()
    moto_url = f"http://{host}:{port}"
    s3 = boto3.client("s3", endpoint_url=moto_url, region_name=REGION, aws_access_key_id="seed", aws_secret_access_key="seed")
    s3.create_bucket(Bucket=BUCKET)
    # The proxy forwards unsigned (it has already judged the key), so moto serves the bucket to anyone it is asked by.
    # moto judges a HEAD as `s3:HeadObject`, which on S3 is `s3:GetObject`'s own.
    policy = {
        "Effect": "Allow",
        "Principal": "*",
        "Action": ["s3:GetObject", "s3:HeadObject", "s3:ListBucket"],
        "Resource": [f"arn:aws:s3:::{BUCKET}", f"arn:aws:s3:::{BUCKET}/*"],
    }
    s3.put_bucket_policy(Bucket=BUCKET, Policy=json.dumps({"Version": "2012-10-17", "Statement": [policy]}))
    # moto keeps its buckets process-wide across servers, so each store writes under a prefix of its own.
    location = f"s3://{BUCKET}/{uuid.uuid4().hex}/chunks.lance"
    seed = vend(moto_url, "seed")
    written = lance.write_dataset(
        table, location, storage_options=seed, data_storage_version="2.2", allow_external_blob_outside_bases=external, max_rows_per_file=rows_per_file
    )
    if indexed is not None:
        written.create_scalar_index(indexed, index)
    store = KeyedStore(moto_url, admitted)
    try:
        yield store, location
    finally:
        store.close()
        moto.stop()


class VendingCatalog:
    """ListTables and DescribeTable for the one table ``chunks`` in every namespace, answered per bearer.

    ``answers`` maps a bearer to the storage options vended to it, to ``"refuse"`` (the spec's PermissionDenied, 403), to
    ``"describe"`` (a caller who may see the table and not read it: answered with no credential, and refused one asked for by
    name, as measured on Sjöbod `c5dca08ee`) or to ``"fail"`` (the spec's ServiceUnavailable, 503). Every request lands in ``calls`` as (operation, bearer,
    traceparent), and is held to the doors and headers `docs/sjobod/used-doors.json` declares (`tests.sjobod_doors`): one
    outside them fails :meth:`close`.
    """

    def __init__(self, location: str, answers: MutableMapping[str, Any]) -> None:
        self.location = location
        self.answers = answers
        #: The properties DescribeTable answers, where a lakehouse names a table's identity (``sjobod.uuid``).
        self.properties: dict[str, str] = {}
        self.calls: list[tuple[str, str | None, str | None]] = []
        self.doors = DoorLedger()
        catalog = self

        class _Handler(http.server.BaseHTTPRequestHandler):
            #: Whether the request asks for a credential by name.
            vend = False

            def _record(self, operation: str) -> str | None:
                length = int(self.headers.get("content-length") or 0)
                body = json.loads(self.rfile.read(length) or b"{}") if length else {}
                if operation == "describe_table" and body.get("vend_credentials") is False:
                    # A describe that asks for no vend mints no credential: a table's identity, asked on each reuse.
                    operation = "describe_identity"
                self.vend = body.get("vend_credentials") is True
                bearer = self.headers.get("Authorization")
                catalog.doors.record(self.command, self.path.partition("?")[0], dict(self.headers.items()))
                catalog.calls.append((operation, bearer, self.headers.get("traceparent")))
                return bearer

            def do_GET(self) -> None:  # noqa: N802 - the stdlib's handler name
                self._record("list_tables")
                self._json(200, {"tables": ["chunks"]})

            def do_POST(self) -> None:  # noqa: N802 - the stdlib's handler name
                bearer = self._record("describe_table")
                answer = catalog.answers.get((bearer or "").removeprefix("Bearer "), "refuse")
                if answer == "describe" and not self.vend:
                    answer = None
                if answer in ("refuse", "describe"):
                    self._json(403, {"error": "refused", "code": 15})
                elif answer == "fail":
                    self._json(503, {"error": "unavailable", "code": 17})
                else:
                    self._json(200, {"location": catalog.location, "storage_options": answer, "properties": dict(catalog.properties)})

            def _json(self, status: int, payload: dict[str, Any]) -> None:
                body = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002 - the stdlib's parameter name
                return None

        self._server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"
        threading.Thread(target=self._server.serve_forever, daemon=True).start()

    def described(self) -> int:
        return sum(1 for operation, _bearer, _trace in self.calls if operation == "describe_table")

    def close(self) -> None:
        self._server.shutdown()
        self.doors.close()
