"""The pinned RustFS on loopback, as the platform's object store an export writes to, with its STS taking the test
cluster's ServiceAccount tokens (AssumeRoleWithWebIdentity).

The binary is the one the Dagger module pins (`.dagger/main.go`'s `RustfsImage`, the image rask's development store
runs): `dagger call test` copies it onto PATH and `make rustfs` exports it to `.localbin/rustfs`. Missing, the fixture
fails rather than skips, so a lane without it reports the gap.

One server per test, on its own volume. Its identity provider is the test's `ServiceAccountIssuer`, read through a mirror
on loopback, as rask's store reads a cluster's: the issuer answers its documents only to a bearer, and the store's OIDC
client sends none, so the mirror fetches them with a token of its own and serves them on (rask's issuer mirror). Then
it is provisioned as the platform's operator provisions a client from `deploy/lakehouse-client.yaml`'s `objectStore`
declaration: the client's buckets, and a canned policy named for each ServiceAccount subject, granting its actions on its
prefixes (RustFS maps a web identity to the canned policy its ``sub`` names). Root's pair is the test's own, in files.
"""

from __future__ import annotations

import json
import os
import secrets
import shutil
import socket
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Final

import boto3
import httpx
import yaml
from botocore.auth import S3SigV4Auth
from botocore.awsrequest import AWSRequest
from botocore.config import Config
from botocore.credentials import Credentials

from tests.identity import API_AUDIENCE, CLUSTER_ISSUER, ServiceAccountIssuer


CLIENT_FILE: Final = Path(__file__).resolve().parent.parent / "deploy" / "object-store-client.yaml"
#: The audience the store's STS takes a ServiceAccount token for (rask's store, `rask-object-store`).
STORE_AUDIENCE: Final = "rask-object-store"
REGION: Final = "us-east-1"
_ACTIONS: Final = {
    "get": ["s3:GetObject"],
    "put": ["s3:PutObject", "s3:AbortMultipartUpload"],
    "delete": ["s3:DeleteObject"],
    "list": ["s3:ListBucket"],
}


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def rustfs_binary() -> str:
    """The pinned binary on PATH or in `.localbin`; a missing one fails the test that needs it."""
    binary = shutil.which("rustfs") or str(Path(__file__).resolve().parent.parent / ".localbin" / "rustfs")
    if not os.access(binary, os.X_OK):
        raise RuntimeError(f"no RustFS binary on PATH or at {binary}: `make rustfs` exports the pinned one")
    return binary


def declared_client() -> dict[str, Any]:
    """The workbench's object-store client as `deploy/object-store-client.yaml` declares it."""
    values = yaml.safe_load(CLIENT_FILE.read_text())
    return values["objectStore"]["provisioning"]["clients"]["workbench"]


def canned_policy(prefixes: list[str], actions: list[str]) -> dict[str, Any]:
    """The policy a declared grant is: each action on each ``<bucket>/<path>`` prefix, listing scoped to its path."""
    statements: list[dict[str, Any]] = []
    for prefix in prefixes:
        bucket, _, path = prefix.partition("/")
        objects = [action for name in actions if name != "list" for action in _ACTIONS[name]]
        if objects:
            statements.append({"Effect": "Allow", "Action": objects, "Resource": f"arn:aws:s3:::{bucket}/{path or '*'}"})
        if "list" in actions:
            listing: dict[str, Any] = {"Effect": "Allow", "Action": ["s3:ListBucket"], "Resource": f"arn:aws:s3:::{bucket}"}
            if path not in {"", "*"}:
                listing["Condition"] = {"StringLike": {"s3:prefix": [path]}}
            statements.append(listing)
    return {"Version": "2012-10-17", "Statement": statements}


class _IssuerMirror:
    """The cluster issuer's discovery and keys, served to anyone on loopback, fetched with a bearer of the mirror's own."""

    def __init__(self, cluster: ServiceAccountIssuer) -> None:
        token = cluster.mint("issuer-mirror", audience=API_AUDIENCE, namespace="kube-system")
        mirror = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002 - the base class names it
                return

            def do_GET(self) -> None:
                answer = httpx.get(cluster.address + self.path, headers={"authorization": f"Bearer {token}"}, timeout=10)
                body = answer.content
                if self.path.endswith("openid-configuration") and answer.status_code == 200:
                    document = answer.json()
                    document["jwks_uri"] = f"{mirror.address}/openid/v1/jwks"
                    body = json.dumps(document).encode()
                self.send_response(answer.status_code)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.address = f"http://127.0.0.1:{self._server.server_address[1]}"
        self._thread = threading.Thread(target=self._server.serve_forever, name="issuer-mirror", daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


class RustfsServer:
    """One RustFS on loopback whose STS takes ``cluster``'s tokens for :data:`STORE_AUDIENCE`, provisioned with the
    workbench's declared client; a port another worker took in between is retried."""

    def __init__(self, binary: str, workdir: Path, cluster: ServiceAccountIssuer) -> None:
        workdir.mkdir(parents=True, exist_ok=True)
        self._mirror = _IssuerMirror(cluster)
        self._root = (f"root{secrets.token_hex(6)}", secrets.token_hex(16))
        (workdir / "access").write_text(self._root[0])
        (workdir / "secret").write_text(self._root[1])
        failures: list[str] = []
        for attempt in range(3):
            port = _free_port()
            volume = workdir / f"data-{attempt}"
            volume.mkdir()
            log = workdir / f"rustfs-{attempt}.log"
            env = {
                "PATH": os.environ.get("PATH", ""),
                "HOME": str(workdir),
                "RUSTFS_VOLUMES": str(volume),
                "RUSTFS_ADDRESS": f"127.0.0.1:{port}",
                "RUSTFS_ACCESS_KEY_FILE": str(workdir / "access"),
                "RUSTFS_SECRET_KEY_FILE": str(workdir / "secret"),
                "RUSTFS_REGION": REGION,
                "RUSTFS_CONSOLE_ENABLE": "false",
                "RUSTFS_CHECK_UPDATE": "false",
                "RUSTFS_OBS_LOG_DIRECTORY": "",
                "RUSTFS_OBS_PROFILING_EXPORT_ENABLED": "false",
                "RUSTFS_IDENTITY_OPENID_CONFIG_URL": f"{self._mirror.address}/.well-known/openid-configuration",
                "RUSTFS_IDENTITY_OPENID_ISSUER": CLUSTER_ISSUER,
                "RUSTFS_IDENTITY_OPENID_CLIENT_ID": STORE_AUDIENCE,
                "RUSTFS_IDENTITY_OPENID_CLAIM_NAME": "sub",
                "RUSTFS_IDENTITY_OPENID_HIDE_FROM_UI": "true",
                "RUSTFS_OUTBOUND_ALLOW_ORIGINS": self._mirror.address,
            }
            process = subprocess.Popen(  # noqa: S603 - argv is a literal around the pinned binary
                [binary, str(volume)], env=env, stdout=log.open("wb"), stderr=subprocess.STDOUT
            )
            self.url = f"http://127.0.0.1:{port}"
            deadline = time.monotonic() + 30
            while process.poll() is None and time.monotonic() < deadline:
                try:
                    if httpx.get(f"{self.url}/health/ready", timeout=2).status_code == 200 and self._is_mine():
                        self._process = process
                        self._provision()
                        return
                except httpx.HTTPError:
                    pass
                time.sleep(0.2)
            process.kill()
            process.wait()
            failures.append(log.read_text(errors="replace")[-2000:])
        self._mirror.close()
        raise RuntimeError("RustFS did not start:\n" + "\n---\n".join(failures))

    def _is_mine(self) -> bool:
        """Its root pair is this server's: another worker's server may have taken the port first and answer readiness."""
        try:
            self.root_client().list_buckets()
        except Exception:  # noqa: BLE001 - any refusal means another server
            return False
        return True

    def root_client(self) -> Any:
        return boto3.client(
            "s3",
            endpoint_url=self.url,
            aws_access_key_id=self._root[0],
            aws_secret_access_key=self._root[1],
            region_name=REGION,
            config=Config(s3={"addressing_style": "path"}, retries={"max_attempts": 1}),
        )

    def root_storage_options(self) -> dict[str, str]:
        """Lance's storage options for root: what a test reads an export back with."""
        return {
            "aws_access_key_id": self._root[0],
            "aws_secret_access_key": self._root[1],
            "aws_endpoint": self.url,
            "aws_region": REGION,
            "allow_http": "true",
            "virtual_hosted_style_request": "false",
        }

    def root_environment(self) -> dict[str, str]:
        """The environment a training script reads the store's address and root's keys from (the card's usage)."""
        return {
            "AWS_ACCESS_KEY_ID": self._root[0],
            "AWS_SECRET_ACCESS_KEY": self._root[1],
            "AWS_ENDPOINT_URL": self.url,
            "AWS_REGION": REGION,
            "AWS_ALLOW_HTTP": "true",
        }

    def _admin(self, method: str, path: str, params: dict[str, str], body: bytes) -> None:
        request = AWSRequest(method=method, url=f"{self.url}{path}", params=params, data=body)
        S3SigV4Auth(Credentials(*self._root), "s3", REGION).add_auth(request)
        prepared = request.prepare()
        answer = httpx.request(method, prepared.url, headers=dict(prepared.headers), content=body, timeout=10)
        answer.raise_for_status()

    def _provision(self) -> None:
        client = declared_client()
        s3 = self.root_client()
        for bucket in [*client["buckets"], "not-granted"]:
            s3.create_bucket(Bucket=bucket)
        for declared in client["policies"].values():
            policy = canned_policy(declared["prefixes"], declared["actions"])
            self._admin("PUT", "/rustfs/admin/v3/add-canned-policy", {"name": declared["subject"]}, json.dumps(policy).encode())

    def close(self) -> None:
        self._process.terminate()
        try:
            self._process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self._process.kill()
            self._process.wait()
        self._mirror.close()


#: What a training script loads an export with: an environment of its own, these pinned, apart from the service's.
TRAINING_ENVIRONMENT: Final = ("datasets==5.2.0", "s3fs==2026.9.0", "pylance==15.0.0")
_LOAD: Final = """
import json, sys
from datasets import load_dataset
train = {call}
json.dump(list(train), sys.stdout, default=str)
"""


def training_script_load(call: str, environment: dict[str, str]) -> list[dict[str, Any]]:
    """Run ``call`` (a `load_dataset(...)` expression) as a training script would, in an isolated environment of
    :data:`TRAINING_ENVIRONMENT` with ``environment`` added to its own, and answer the rows it loaded."""
    uv = shutil.which("uv")
    if uv is None:
        raise RuntimeError("no uv on PATH: a training script's environment is built with `uv run --isolated`")
    argv = [uv, "run", "--isolated", "--no-project", "--python", "3.13"]
    for requirement in TRAINING_ENVIRONMENT:
        argv += ["--with", requirement]
    argv += ["python", "-c", _LOAD.format(call=call)]
    ran = subprocess.run(  # noqa: S603 - argv is uv, pinned requirements and a literal script around the test's call
        argv, env={**os.environ, **environment}, capture_output=True, text=True, timeout=600, check=False
    )
    if ran.returncode != 0:
        raise RuntimeError(f"the training script failed ({ran.returncode}):\n{ran.stderr[-4000:]}")
    return json.loads(ran.stdout)
