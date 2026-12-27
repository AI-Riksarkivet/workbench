"""The object store the scale reading can read its datasets from (`scripts/readings/scale_readings.py --store s3`): the pinned RustFS
(`make rustfs`, `.localbin/rustfs`, the binary the suite's `tests/rustfs.py` runs) on the loopback, behind a proxy of
the reading's own that adds a stated delay to every request and counts the requests and the bytes it answers.

RustFS keeps its volume and its root pair under ``<catalog>/s3`` (the pair in two files, made once, readable by their
owner alone, as `tests/rustfs.py` keeps them), so the datasets written into its bucket stay between runs. Root's pair is
read from those files by the writer alone (`scripts/readings/seed_scale_corpus.seed`, in this process) and never put in an
environment or a declaration: the stack reads the bucket anonymously, as a public bucket is read (the source's
``aws_skip_signature``, on `workbench.source_keys`' list), through a bucket policy that lets anyone get and list and
nobody write.

The delay stands for the time to an object store's first byte: it is slept once per request before the request is
forwarded, so a read of many small ranges pays it many times, as it would against a store across a network. Bytes are
counted as the proxy answers them.
"""

from __future__ import annotations

import contextlib
import http.client
import json
import os
import secrets
import socket
import subprocess
import sys
import threading
import time
from collections.abc import Generator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Final

import boto3
import httpx
from botocore.config import Config

from scripts.readings.scale_stack import LOOPBACK, PROXY_PORT, RUSTFS_PORT


ROOT = Path(__file__).resolve().parents[2]
REGION: Final = "us-east-1"
BUCKET: Final = "scale"
#: Where in the bucket the directory catalog lies: ``s3://scale/scale``, the source ``scale`` as on a local disk.
CATALOG_ROOT: Final = f"s3://{BUCKET}/scale"
#: How much of an answer the proxy reads from RustFS before it passes it on.
CHUNK: Final = 1024 * 1024
#: How many requests since a reset the proxy names by method and path, so a case says what it asked the store first.
NAMED_REQUESTS: Final = 64


class Traffic:
    """What the proxy answered since it was last reset: requests by method, the bytes of their bodies, and the first
    :data:`NAMED_REQUESTS` by method and path."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.reset()

    def reset(self) -> None:
        with self._lock:
            self._requests: dict[str, int] = {}
            self._bytes = 0
            self._named: list[str] = []

    def add(self, method: str, path: str, size: int) -> None:
        with self._lock:
            self._requests[method] = self._requests.get(method, 0) + 1
            self._bytes += size
            if len(self._named) < NAMED_REQUESTS:
                self._named.append(f"{method} {path} {size}")

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                "requests": dict(self._requests),
                "requests_total": sum(self._requests.values()),
                "bytes_answered": self._bytes,
                "first_requests": list(self._named),
            }


class _Server(ThreadingHTTPServer):
    #: 64 readers open many store connections at once: the standard library's backlog of 5 drops their connects, which
    #: the client retries a second and more later.
    request_queue_size = 1024
    daemon_threads = True

    def handle_error(self, request: socket.socket | tuple[bytes, socket.socket], client_address: Any) -> None:  # noqa: ANN401
        """A client gone mid-request (the stack stopped between cases) is no fault of the proxy's and prints nothing;
        anything else is printed as the standard library prints it."""
        if isinstance(sys.exc_info()[1], ConnectionError):
            return
        super().handle_error(request, client_address)


class _DelayProxy:
    """A loopback HTTP/1.1 proxy to RustFS that sleeps ``latency_ms`` before forwarding each request, with one upstream
    connection per handler thread kept open, as the client keeps its own."""

    def __init__(self, upstream_port: int, traffic: Traffic) -> None:
        self.latency_ms = 0
        proxy = self
        local = threading.local()

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            # Headers and body go out as two writes: with Nagle's algorithm on, the body waits for the client's delayed
            # acknowledgement of the headers, about 40 ms an answer (measured 2026-12-07: a repeated page took 46 ms
            # through the proxy at no injected delay, and 4 to 5 ms with this set).
            disable_nagle_algorithm = True

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002 - the base class names it
                return

            def _upstream(self) -> http.client.HTTPConnection:
                if not hasattr(local, "connection"):
                    local.connection = http.client.HTTPConnection(LOOPBACK, upstream_port, timeout=300)
                return local.connection

            def _forward(self) -> None:
                """A GET or HEAD, which carries no body and may be sent again on a new connection when the kept one
                was closed under it."""
                if proxy.latency_ms:
                    time.sleep(proxy.latency_ms / 1000)
                headers = {name: value for name, value in self.headers.items() if name.lower() not in ("connection", "keep-alive")}
                try:
                    self._upstream().request(self.command, self.path, headers=headers)
                    answer = self._upstream().getresponse()
                except (http.client.HTTPException, OSError):
                    local.connection.close()
                    del local.connection
                    self._upstream().request(self.command, self.path, headers=headers)
                    answer = self._upstream().getresponse()
                declared = answer.getheader("content-length")
                payload = b"" if declared is not None or self.command == "HEAD" else answer.read()
                self.send_response(answer.status, answer.reason)
                for name, value in answer.getheaders():
                    if name.lower() not in ("connection", "keep-alive", "transfer-encoding", "content-length"):
                        self.send_header(name, value)
                size = int(declared) if declared is not None else len(payload)
                self.send_header("content-length", str(size))
                self.end_headers()
                if self.command == "HEAD":
                    answer.read()
                    traffic.add(self.command, self.path, 0)
                    return
                if declared is None:
                    self.wfile.write(payload)
                else:
                    while chunk := answer.read(CHUNK):
                        self.wfile.write(chunk)
                traffic.add(self.command, self.path, size)

            def _refuse(self) -> None:
                """The stack reads the store anonymously and writes nothing: any other method is refused here."""
                self.send_error(405, "the scale reading's proxy forwards GET and HEAD only")

            do_GET = do_HEAD = _forward
            do_PUT = do_POST = do_DELETE = do_PATCH = _refuse

        self._server = _Server((LOOPBACK, PROXY_PORT), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, name="scale-store-proxy", daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


class ObjectStore:
    """RustFS under ``<catalog>/s3`` and the delay proxy in front of it, while the block of :func:`running` lasts."""

    def __init__(self, directory: Path, proxy: _DelayProxy, traffic: Traffic, root_pair: tuple[str, str]) -> None:
        self.directory = directory
        self.traffic = traffic
        self._proxy = proxy
        self._root_pair = root_pair

    @property
    def latency_ms(self) -> int:
        return self._proxy.latency_ms

    @latency_ms.setter
    def latency_ms(self, value: int) -> None:
        self._proxy.latency_ms = value

    @property
    def endpoint(self) -> str:
        """Where the stack reads the store: the proxy."""
        return f"http://{LOOPBACK}:{PROXY_PORT}"

    def writer_properties(self) -> dict[str, str]:
        """The directory catalog's properties the writer opens it with: root's pair, straight to RustFS, in this process."""
        options = {
            "aws_access_key_id": self._root_pair[0],
            "aws_secret_access_key": self._root_pair[1],
            "aws_endpoint": f"http://{LOOPBACK}:{RUSTFS_PORT}",
            "aws_region": REGION,
            "allow_http": "true",
            "virtual_hosted_style_request": "false",
        }
        return {"root": CATALOG_ROOT, **{f"storage.{key}": value for key, value in options.items()}}

    def declaration(self) -> dict[str, Any]:
        """The reading's source on the store: the same source ``scale`` as on a disk, read anonymously through the proxy."""
        return {
            "sources": [
                {
                    "kind": "namespace",
                    "name": "scale",
                    "title": "Scale reading on the object store (synthetic, scripts/readings/seed_scale_corpus.py)",
                    "impl": "dir",
                    "properties": {"root": CATALOG_ROOT},
                    "storage": {
                        "aws_endpoint": self.endpoint,
                        "aws_region": REGION,
                        "allow_http": "true",
                        "virtual_hosted_style_request": "false",
                        "aws_skip_signature": "true",
                    },
                    "annotatable": True,
                }
            ]
        }


def _root_pair(directory: Path) -> tuple[str, str]:
    """Root's pair from ``directory``'s two files. When either is missing (a first run, or one cut between the two
    writes) both are written again with a fresh random pair, each under a temporary name first and renamed into place,
    the secret before the access key, so a file under its own name is always complete and the access key's presence
    means both are there."""
    access, secret = directory / "access", directory / "secret"
    if not (access.exists() and secret.exists()):
        for path, value in ((secret, secrets.token_hex(16)), (access, f"root{secrets.token_hex(6)}")):
            pending = path.with_name(f"{path.name}.pending")
            pending.unlink(missing_ok=True)
            descriptor = os.open(pending, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(descriptor, "w", encoding="utf-8") as file:
                file.write(value)
            pending.replace(path)
    return access.read_text(encoding="utf-8").strip(), secret.read_text(encoding="utf-8").strip()


def _provision(pair: tuple[str, str]) -> None:
    """The bucket, and its policy: anyone may get and list, nobody but root may write."""
    s3 = boto3.client(
        "s3",
        endpoint_url=f"http://{LOOPBACK}:{RUSTFS_PORT}",
        aws_access_key_id=pair[0],
        aws_secret_access_key=pair[1],
        region_name=REGION,
        config=Config(s3={"addressing_style": "path"}, retries={"max_attempts": 1}),
    )
    if BUCKET not in {bucket["Name"] for bucket in s3.list_buckets().get("Buckets", [])}:
        s3.create_bucket(Bucket=BUCKET)
    anyone = {"AWS": ["*"]}
    policy = {
        "Version": "2012-10-17",
        "Statement": [
            {"Effect": "Allow", "Principal": anyone, "Action": ["s3:GetObject"], "Resource": [f"arn:aws:s3:::{BUCKET}/*"]},
            {"Effect": "Allow", "Principal": anyone, "Action": ["s3:ListBucket"], "Resource": [f"arn:aws:s3:::{BUCKET}"]},
        ],
    }
    s3.put_bucket_policy(Bucket=BUCKET, Policy=json.dumps(policy))


def rustfs_binary() -> str:
    binary = ROOT / ".localbin" / "rustfs"
    if not os.access(binary, os.X_OK):
        raise SystemExit(f"no RustFS at {binary}: `make rustfs` exports the pinned one")
    return str(binary)


@contextlib.contextmanager
def running(catalog: Path) -> Generator[ObjectStore]:
    """RustFS on :data:`RUSTFS_PORT` over ``<catalog>/s3``, provisioned, and the proxy on :data:`PROXY_PORT`; both stopped
    however the block ends."""
    directory = catalog / "s3"
    (directory / "data").mkdir(parents=True, exist_ok=True)
    pair = _root_pair(directory)
    environment = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": str(directory),
        "RUSTFS_VOLUMES": str(directory / "data"),
        "RUSTFS_ADDRESS": f"{LOOPBACK}:{RUSTFS_PORT}",
        "RUSTFS_ACCESS_KEY_FILE": str(directory / "access"),
        "RUSTFS_SECRET_KEY_FILE": str(directory / "secret"),
        "RUSTFS_REGION": REGION,
        "RUSTFS_CONSOLE_ENABLE": "false",
        "RUSTFS_CHECK_UPDATE": "false",
        "RUSTFS_OBS_LOG_DIRECTORY": "",
        "RUSTFS_OBS_PROFILING_EXPORT_ENABLED": "false",
    }
    with (directory / "rustfs.log").open("ab") as log:
        process = subprocess.Popen([rustfs_binary(), str(directory / "data")], env=environment, stdout=log, stderr=subprocess.STDOUT)  # noqa: S603
        proxy: _DelayProxy | None = None
        try:
            deadline = time.monotonic() + 60
            while True:
                if process.poll() is not None:
                    raise RuntimeError(f"RustFS stopped while starting (exit {process.returncode}); see {log.name}")
                with contextlib.suppress(httpx.HTTPError):
                    if httpx.get(f"http://{LOOPBACK}:{RUSTFS_PORT}/health/ready", timeout=2).status_code == 200:
                        break
                if time.monotonic() > deadline:
                    raise RuntimeError(f"RustFS did not answer within 60 s; see {log.name}")
                time.sleep(0.2)
            _provision(pair)
            traffic = Traffic()
            proxy = _DelayProxy(RUSTFS_PORT, traffic)
            yield ObjectStore(directory, proxy, traffic, pair)
        finally:
            if proxy is not None:
                proxy.close()
            process.terminate()
            try:
                process.wait(timeout=30)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
