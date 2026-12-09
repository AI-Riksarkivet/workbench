"""The viewer and `derive` on loopback sockets, each the app its pod serves, wired as the chart wires them (ADR 0043).

The viewer signs a link for one cell and asks `derive` on its pod's projected token for `derive`'s audience
(`VIEWER_DERIVE_TOKEN_FILE`, written as the kubelet writes it by the test's `ServiceAccountIssuer`); `derive` verifies that
token against the cluster issuer's key set as the development cluster publishes it, through the issuer mirror
(`scripts/issuer_mirror.py`, the cluster answering its documents only to a bearer as k3s does), and reads the cell back
through the viewer's signed media door over HTTP. Nothing is stood in for: both apps, the mirror and the issuer run.
`derive` runs in a process of its own under uvicorn's own command line, as its pod runs it: on the event loop uvicorn
picks there (uvloop, which the image ships), with an at-fork hook of the suite's in that process (:data:`_LAUNCH`), so a
test sees how each decode's process is started from derive's own serving process rather than from the suite's.

:func:`viewer_and_derive` yields a client of the viewer's socket, `derive`'s address, and the issuer that mints tokens.
"""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import threading
import time
from collections.abc import Generator, Mapping
from contextlib import contextmanager
from pathlib import Path
from typing import Final

import httpx
import uvicorn
from fastapi import FastAPI
from pydantic import BaseModel, ConfigDict

from derive.config import DeriveSettings
from scripts.issuer_mirror import MirrorSettings
from scripts.issuer_mirror import create_app as create_mirror
from tests.identity import API_AUDIENCE, ServiceAccountIssuer
from viewer.core.config import ViewerSettings, get_viewer_settings
from viewer.main import create_viewer_app


#: The audience `derive` verifies its callers' tokens for (the chart's `derive.audience`).
DERIVE_AUDIENCE: Final = "workbench-derive"
#: The viewer's ServiceAccount, the one subject `derive` admits.
VIEWER_ACCOUNT: Final = "workbench-viewer"
VIEWER_SUBJECT: Final = f"system:serviceaccount:workbench:{VIEWER_ACCOUNT}"


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


@contextmanager
def served(app: FastAPI, port: int) -> Generator[str]:
    """``app`` under uvicorn on the loopback ``port``, its lifespan run, until the block ends."""
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 15
    while not server.started:
        if not thread.is_alive() or time.monotonic() > deadline:
            raise RuntimeError(f"{app.title} did not start on {port}")
        time.sleep(0.01)
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        thread.join(timeout=15)


#: uvicorn's own command line, run with an at-fork hook in the serving process first: the hook appends a line to the file
#: ``sys.argv[1]`` names in any child that process forks, so a test can tell whether a decode was started by fork (whose
#: child runs every such hook before its exec) or by posix_spawn (whose child runs none).
_LAUNCH: Final = """
import os, sys
import uvicorn.main
marker = sys.argv.pop(1)
os.register_at_fork(after_in_child=lambda: open(marker, "a").write("forked\\n"))
sys.argv[0] = "uvicorn"
uvicorn.main.main()
"""


@contextmanager
def served_derive(settings: Mapping[str, str], port: int, at_fork_marker: Path) -> Generator[str]:
    """`derive` under uvicorn (its default event loop, as the pod's command runs it) in a process of its own on the
    loopback ``port``, its environment ``settings`` (validated here first, so a wrong one fails the test rather than the
    process), until the block ends; a child it forks appends to ``at_fork_marker`` (:data:`_LAUNCH`)."""
    DeriveSettings.model_validate(settings)
    command = [sys.executable, "-c", _LAUNCH, str(at_fork_marker), "derive.main:app", "--host", "127.0.0.1", f"--port={port}", "--log-level=warning"]
    server = subprocess.Popen(command, env={**os.environ, **settings})  # noqa: S603 - the suite's own interpreter and arguments
    address = f"http://127.0.0.1:{port}"
    try:
        deadline = time.monotonic() + 30
        while True:
            if server.poll() is not None:
                raise RuntimeError(f"derive ended with status {server.returncode} before it listened on {port}")
            try:
                if httpx.get(f"{address}/readyz", timeout=1).status_code == 200:
                    break
            except httpx.TransportError:
                pass
            if time.monotonic() > deadline:
                raise RuntimeError(f"derive was not ready on {port} within 30 s")
            time.sleep(0.05)
        yield address
    finally:
        server.terminate()
        try:
            server.wait(timeout=15)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait()


class Pair(BaseModel):
    """The two services as a test reaches them."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    #: A client of the viewer's socket, as the browser's requests reach it.
    viewer: httpx.Client
    #: `derive`'s address.
    derive: str
    #: The cluster's issuer, to mint another pod's token.
    cluster: ServiceAccountIssuer
    #: The token file the viewer presents to `derive`.
    viewer_token: Path
    #: Where a child `derive`'s serving process forked would have written: absent while every decode was spawned.
    forked: Path


@contextmanager
def viewer_and_derive(
    viewer_env: Mapping[str, object], cluster: ServiceAccountIssuer, tmp_path: Path, derive_env: Mapping[str, str] | None = None
) -> Generator[Pair]:
    """The viewer on ``viewer_env`` (which signs media links: `tests.openbao.WorkbenchStore.viewer`) and `derive` on
    ``derive_env`` beside the wiring, each on its own socket, with the issuer mirror `derive` reads the keys from."""
    mirror_port, viewer_port, derive_port = _free_port(), _free_port(), _free_port()
    forked = tmp_path / "derive-forked"
    mirror_url, viewer_url, derive_url = (f"http://127.0.0.1:{port}" for port in (mirror_port, viewer_port, derive_port))
    mirror_token = cluster.project(tmp_path / "mirror" / "token", "workbench-openfga-issuer-mirror", audience=API_AUDIENCE)
    viewer_token = cluster.project(tmp_path / "derive-identity" / "token", VIEWER_ACCOUNT, audience=DERIVE_AUDIENCE)
    mirror = create_mirror(
        MirrorSettings.model_validate(
            {
                "WORKBENCH_ISSUER_MIRROR_UPSTREAM": cluster.address,
                "WORKBENCH_ISSUER_MIRROR_PUBLIC_URL": mirror_url,
                "WORKBENCH_ISSUER_MIRROR_TOKEN_FILE": str(mirror_token),
            }
        )
    )
    derive_settings = {
        "DERIVE_MEDIA_URL": f"{viewer_url}/api/signed-media",
        "DERIVE_CALLER_ISSUER": cluster.issuer,
        "DERIVE_CALLER_KEYS_URL": mirror_url,
        "DERIVE_CALLER_KEYS_ALLOW_HTTP": "true",
        "DERIVE_AUDIENCE": DERIVE_AUDIENCE,
        "DERIVE_CALLERS": VIEWER_SUBJECT,
        # The suite runs its services with sign-in off by default; `derive` here verifies its callers as in a cluster.
        "WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED": "false",
        **(derive_env or {}),
    }
    viewer_settings = ViewerSettings.model_validate({**viewer_env, "VIEWER_DERIVE_URL": derive_url, "VIEWER_DERIVE_TOKEN_FILE": str(viewer_token)})
    viewer = create_viewer_app(viewer_settings)
    viewer.dependency_overrides[get_viewer_settings] = lambda: viewer_settings
    with (
        served(mirror, mirror_port),
        served_derive(derive_settings, derive_port, forked),
        served(viewer, viewer_port),
        httpx.Client(base_url=viewer_url, timeout=60) as client,
    ):
        yield Pair(viewer=client, derive=derive_url, cluster=cluster, viewer_token=viewer_token, forked=forked)
