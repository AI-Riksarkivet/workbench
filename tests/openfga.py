"""The pinned OpenFGA server on loopback, in memory, for the offline suites that assert who may do what.

The binary is the one the Dagger module pins (`.dagger/main.go`'s `OpenfgaImage`): `dagger call test` copies it onto
PATH and `make openfga` exports it to `.localbin/openfga` from the same image. Missing, the fixture fails rather than
skips, so a lane without it reports the gap.

It runs with OpenFGA's check and iterator caches on, as a platform's OpenFGA may for scale, so a test that revokes and
checks again proves the read asked past them. It authenticates nobody unless a test gives it a config file (``config``,
the OpenFGA config the development fixture ships, `deploy/fixtures/openfga/chart/files/config.yaml`), which the server
reads from its working directory; the flags here, the in-memory datastore and the loopback ports among them, take
precedence over the file's.
"""

from __future__ import annotations

import asyncio
import os
import shutil
import subprocess
import time
import uuid
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any, Final

import httpx
import yaml

from tests.loopback import free_port, listens
from workbench.governed import fga


def openfga_binary() -> str:
    """The pinned server binary on PATH or in `.localbin`; a missing one fails the test that needs it."""
    binary = shutil.which("openfga") or str(Path(__file__).resolve().parent.parent / ".localbin" / "openfga")
    if not os.access(binary, os.X_OK):
        raise RuntimeError(f"no OpenFGA server binary on PATH or at {binary}: `make openfga` exports the pinned one")
    return binary


#: The suite's datastore: in memory, with OpenFGA's check and iterator caches on (the module's docstring says why).
IN_MEMORY: Final = (
    "--datastore-engine=memory",
    "--check-query-cache-enabled",
    "--check-query-cache-ttl=1h",
    "--check-iterator-cache-enabled",
    "--check-iterator-cache-ttl=1h",
    "--list-objects-iterator-cache-enabled",
    "--list-objects-iterator-cache-ttl=1h",
)


class OpenFgaServer:
    """One OpenFGA process. OpenFGA takes only port numbers (given port 0 it names its gRPC port and not its HTTP one,
    measured on 1.23.1), so it is started on two free ones and counted as started once that very process listens on both
    (`tests.loopback`): a server that found a port taken by another process ends, and is started again on two others, at
    most three times."""

    def __init__(
        self,
        binary: str,
        log_dir: Path,
        *,
        config: Mapping[str, Any] | None = None,
        datastore: Sequence[str] = IN_MEMORY,
        env: Mapping[str, str] | None = None,
    ) -> None:
        """``config``: an OpenFGA config file's content, written where the server reads it; none authenticates nobody.
        ``datastore``: the flags naming its datastore and how it is used; ``env``: its environment, else the suite's."""
        workdir = log_dir / "openfga-config"
        workdir.mkdir(parents=True, exist_ok=True)
        if config is not None:
            (workdir / "config.yaml").write_text(yaml.safe_dump(dict(config)), encoding="utf-8")
        failures: list[str] = []
        for attempt in range(3):
            http_port, grpc_port = free_port(), free_port()
            self.log = log_dir / f"openfga-{attempt}.log"
            process = subprocess.Popen(  # noqa: S603 - argv is a literal around the pinned binary
                [
                    binary,
                    "run",
                    *datastore,
                    f"--http-addr=127.0.0.1:{http_port}",
                    f"--grpc-addr=127.0.0.1:{grpc_port}",
                    "--playground-enabled=false",
                    "--metrics-enabled=false",
                    "--log-level=warn",
                ],
                cwd=workdir,
                env=None if env is None else dict(env),
                stdout=subprocess.DEVNULL,
                stderr=self.log.open("wb"),
            )
            url = f"http://127.0.0.1:{http_port}"
            deadline = time.monotonic() + 30
            while process.poll() is None and time.monotonic() < deadline:
                try:
                    # An answer alone may be another worker's server on a port this one could not bind.
                    if httpx.get(f"{url}/healthz", timeout=1).status_code == 200 and listens(process.pid, http_port) and listens(process.pid, grpc_port):
                        self._process, self.url = process, url
                        self.grpc_address = f"127.0.0.1:{grpc_port}"
                        return
                except httpx.TransportError:
                    pass
                time.sleep(0.05)
            process.kill()
            process.wait(timeout=10)
            failures.append(self.log.read_text(errors="replace")[-2000:] or f"no /healthz answer at {url} within 30 s")
        raise RuntimeError(f"OpenFGA did not start: {failures}")

    def close(self) -> None:
        self._process.terminate()
        self._process.wait(timeout=10)


class OpenFgaStore:
    """A store of one test's own on the server, holding the model the services load, provisioned as the writer does."""

    def __init__(self, url: str, name: str | None = None) -> None:
        self.url = url
        self.name = name or f"test-{uuid.uuid4().hex}"
        self.store_id, self.model_id = asyncio.run(fga.provision(url, credential_file=None, store_name=self.name))

    def write(self, *grants: tuple[str, str, str]) -> None:
        """Write ``(user, relation, object)`` tuples straight to the store, as a declaration or a door would."""

        async def _write() -> None:
            authz = fga.Authorizer(fga.make_client(self.url, credential_file=None, store_id=self.store_id, model_id=self.model_id))
            try:
                await authz.write(fga.Grant(user=u, relation=r, object=o) for u, r, o in grants)
            finally:
                await authz.close()

        asyncio.run(_write())

    def delete(self, *grants: tuple[str, str, str]) -> None:
        """Delete ``(user, relation, object)`` tuples, as a declaration that drops them converges."""

        async def _delete() -> None:
            authz = fga.Authorizer(fga.make_client(self.url, credential_file=None, store_id=self.store_id, model_id=self.model_id))
            try:
                await authz.delete([fga.Grant(user=u, relation=r, object=o) for u, r, o in grants])
            finally:
                await authz.close()

        asyncio.run(_delete())

    def tuples(self, obj: str) -> set[tuple[str, str, str]]:
        """Every ``(user, relation, object)`` the store holds on ``obj``."""

        async def _read() -> set[tuple[str, str, str]]:
            authz = fga.Authorizer(fga.make_client(self.url, credential_file=None, store_id=self.store_id, model_id=self.model_id))
            try:
                return {(g.user, g.relation, g.object) for g in await authz.grants_on(obj)}
            finally:
                await authz.close()

        return asyncio.run(_read())
