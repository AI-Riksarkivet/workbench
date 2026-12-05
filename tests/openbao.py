"""The pinned OpenBao on loopback, as the platform's secret store, for the offline suites that sign media links and issue
database logins.

The binary is the one the Dagger module pins (`.dagger/main.go`'s `OpenbaoImage`, the image rask's development store
runs): `dagger call test` copies it onto PATH and `make openbao` exports it to `.localbin/bao`. Missing, the fixture
fails rather than skips, so a lane without it reports the gap.

One `bao server -dev` per xdist worker, in memory. A test takes the workbench's objects on it as `deploy/openbao-client.yaml`
declares them (:class:`WorkbenchStore`), created the way the store's operator creates a client's objects (rask's
docs/OPERATORS.md § 10): policies `client.<scope>.<policy>`, login roles `client.workbench.<role>` bound to one
ServiceAccount and audience with no default policy, the database engine and its issuer password, its static roles once
the database holds their logins (:meth:`WorkbenchStore.write_static_roles`), and the transit keys with their rotation.
Each test's objects are its own: under `clients/<scope>/` (``scope`` the client's id and a suffix unique to the store,
every declared path moved there) and on a login mount of its own, so no two tests' objects share a path on one server,
whatever an earlier test left behind.
Kubernetes auth needs an API server to review a token, so the login roles are on OpenBao's `jwt` method instead, which
checks the same token (the test's `ServiceAccountIssuer`) offline against the issuer's key and the same bounds (one
subject, one audience): the login is the same call (`POST auth/<mount>/login` with `role` and `jwt`).
"""

from __future__ import annotations

import os
import secrets
import shutil
import socket
import subprocess
import time
import uuid
from pathlib import Path
from typing import Any

import httpx
import yaml

from tests.identity import ServiceAccountIssuer


CLIENT_FILE = Path(__file__).resolve().parent.parent / "deploy" / "openbao-client.yaml"
CLIENT_ID = "workbench"


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def openbao_binary() -> str:
    """The pinned binary on PATH or in `.localbin`; a missing one fails the test that needs it."""
    binary = shutil.which("bao") or str(Path(__file__).resolve().parent.parent / ".localbin" / "bao")
    if not os.access(binary, os.X_OK):
        raise RuntimeError(f"no OpenBao binary on PATH or at {binary}: `make openbao` exports the pinned one")
    return binary


def _seconds(lifetime: str) -> int:
    return int(lifetime[:-1]) * {"s": 1, "m": 60, "h": 3600}[lifetime[-1]]


class OpenBaoServer:
    """One `bao server -dev` process; a port another worker took in between is retried, unless ``port`` names its own."""

    def __init__(self, binary: str, workdir: Path, *, port: int | None = None) -> None:
        self.root_token = secrets.token_hex(16)
        failures: list[str] = []
        for attempt in range(3 if port is None else 1):
            chosen = port or _free_port()
            log = workdir / f"openbao-{attempt}.log"
            process = subprocess.Popen(  # noqa: S603 - argv is a literal around the pinned binary
                [binary, "server", "-dev", f"-dev-root-token-id={self.root_token}", f"-dev-listen-address=127.0.0.1:{chosen}", "-dev-no-store-token"],
                env={"HOME": str(workdir), "PATH": os.environ.get("PATH", "")},
                stdout=subprocess.DEVNULL,
                stderr=log.open("wb"),
            )
            self.address = f"http://127.0.0.1:{chosen}"
            deadline = time.monotonic() + 30
            while process.poll() is None and time.monotonic() < deadline:
                try:
                    # Its own root token, not only an answer: another worker's server may have taken the port first,
                    # and would answer its health check.
                    mine = httpx.get(f"{self.address}/v1/auth/token/lookup-self", headers={"X-Vault-Token": self.root_token}, timeout=1)
                    if mine.status_code == 200 and process.poll() is None:
                        self._process = process
                        self.root = httpx.Client(base_url=f"{self.address}/v1/", headers={"X-Vault-Token": self.root_token}, timeout=10)
                        return
                except httpx.HTTPError:
                    pass
                time.sleep(0.05)
            process.kill()
            process.wait(timeout=10)
            failures.append(log.read_text(errors="replace")[-2000:] or f"no answer on {self.address} within 30 s")
        raise RuntimeError(f"OpenBao did not start: {failures}")

    def call(self, method: str, path: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
        """One call as the store's operator; a refusal fails the test that made it."""
        answer = self.root.request(method, path, json=body)
        if answer.is_error:
            raise RuntimeError(f"{method} {path}: {answer.status_code} {answer.text}")
        return answer.json() if answer.content else {}

    def close(self) -> None:
        self.root.close()
        self._process.terminate()
        self._process.wait(timeout=20)


class WorkbenchStore:
    """The workbench's objects on the worker's store, as `deploy/openbao-client.yaml` declares them, with a Kubernetes
    login stand-in of this test's own (its mount, trusting this test's cluster). ``databases`` gives each declared
    connection the URL of the test's own server in place of the estate's. Removed again by :meth:`close`."""

    def __init__(self, server: OpenBaoServer, cluster: ServiceAccountIssuer, *, databases: dict[str, str] | None = None) -> None:
        self.server = server
        self.cluster = cluster
        unique = uuid.uuid4().hex[:8]
        self.auth_mount = f"k8s-{unique}"
        self.scope = f"{CLIENT_ID}-{unique}"
        declared = yaml.safe_load(CLIENT_FILE.read_text())["clients"][CLIENT_ID]
        self.declared: dict[str, Any] = declared
        self.own = f"clients/{self.scope}"
        self.transit = f"{self.own}/transit"
        self.database = f"{self.own}/database"
        self.issuer_passwords: dict[str, str] = {}
        try:
            self._declare(databases or {})
        except BaseException:
            self.close()
            raise

    def _declare(self, databases: dict[str, str]) -> None:
        server, cluster, declared, own = self.server, self.cluster, self.declared, self.own
        server.call("POST", f"sys/auth/{self.auth_mount}", {"type": "jwt"})
        server.call("POST", f"auth/{self.auth_mount}/config", {"jwt_validation_pubkeys": [cluster.public_pem()], "bound_issuer": cluster.issuer})
        for name, paths in declared.get("policies", {}).items():
            rules = [f'path "{self._moved(path)}" {{ capabilities = {list(caps)!r} }}'.replace("'", '"') for path, caps in paths.items()]
            server.call("PUT", f"sys/policies/acl/client.{self.scope}.{name}", {"policy": "\n".join(rules)})
        for name, role in declared.get("roles", {}).items():
            server.call(
                "POST",
                f"auth/{self.auth_mount}/role/client.{CLIENT_ID}.{name}",
                {
                    "role_type": "jwt",
                    "user_claim": "sub",
                    "bound_subject": f"system:serviceaccount:{declared['namespace']}:{role['serviceAccount']}",
                    "bound_audiences": [role["audience"]],
                    "token_policies": [f"client.{self.scope}.{policy}" for policy in role["policies"]],
                    "token_no_default_policy": True,
                    "token_ttl": _seconds(role.get("tokenTtl", "15m")),
                    "token_max_ttl": _seconds(role.get("tokenMaxTtl", "1h")),
                },
            )
        if declared.get("databases"):
            server.call("POST", f"sys/mounts/{self.database}", {"type": "database"})
            server.call("POST", f"sys/mounts/{own}/kv", {"type": "kv", "options": {"version": "2"}})
            self._await_versioned(f"{own}/kv")
        for connection, spec in declared.get("databases", {}).items():
            password = secrets.token_urlsafe(24)
            self.issuer_passwords[connection] = password
            server.call("POST", f"{own}/kv/data/{connection}-issuer", {"data": {"password": password}})
            url = databases.get(connection, spec["url"])
            server.call(
                "POST",
                f"{self.database}/config/{connection}",
                {
                    "plugin_name": "postgresql-database-plugin",
                    "connection_url": url,
                    "username": spec["username"],
                    "password": password,
                    "password_authentication": "scram-sha-256",
                    "verify_connection": False,
                    "allowed_roles": [*spec.get("roles", {}), *spec.get("staticRoles", {})],
                },
            )
            for role, statements in spec.get("roles", {}).items():
                server.call(
                    "POST",
                    f"{self.database}/roles/{role}",
                    {
                        "db_name": connection,
                        "creation_statements": statements["creationStatements"],
                        "revocation_statements": statements["revocationStatements"],
                        "default_ttl": _seconds(statements.get("defaultTtl", "15m")),
                        "max_ttl": _seconds(statements.get("maxTtl", "1h")),
                    },
                )
        if declared.get("transitKeys"):
            server.call("POST", f"sys/mounts/{self.transit}", {"type": "transit"})
        for key, spec in declared.get("transitKeys", {}).items():
            server.call("POST", f"{self.transit}/keys/{key}", {"type": spec["type"]})
            server.call(
                "POST",
                f"{self.transit}/keys/{key}/config",
                {"auto_rotate_period": _seconds(spec.get("autoRotatePeriod", "0s")), "min_decryption_version": spec.get("minDecryptionVersion", 1)},
            )

    def write_static_roles(self, *, rotation_period: str | None = None) -> None:
        """Write each declared static role, which sets its login's password at once: as the store's seed does, once the
        client's database holds the login and its issuer administers it. ``rotation_period`` replaces the declared one, so
        a test can watch a scheduled rotation; writing a role again keeps its password."""
        for connection, spec in self.declared.get("databases", {}).items():
            for role, static in spec.get("staticRoles", {}).items():
                period = _seconds(rotation_period or static["rotationPeriod"])
                self.server.call(
                    "POST", f"{self.database}/static-roles/{role}", {"db_name": connection, "username": static["username"], "rotation_period": period}
                )

    def _moved(self, path: str) -> str:
        """A declared path under ``clients/<client>/`` as this store's own, under ``clients/<scope>/``."""
        declared = f"clients/{CLIENT_ID}/"
        return f"{self.own}/{path.removeprefix(declared)}" if path.startswith(declared) else path

    def _await_versioned(self, mount: str) -> None:
        """Wait until a KV version 2 mount takes writes: a new one answers 400 "Upgrading from non-versioned to versioned
        data" for a moment after it is mounted (OpenBao's `kv` plugin upgrades its storage in the background)."""
        deadline = time.monotonic() + 30
        while (answer := self.server.root.get(f"{mount}/config")).is_error:
            if time.monotonic() > deadline:
                raise RuntimeError(f"the KV mount {mount} did not finish upgrading: {answer.status_code} {answer.text}")
            time.sleep(0.05)

    def settings(self, tmp_path: Path, role: str) -> dict[str, str]:
        """A service's `WORKBENCH_SECRET_STORE_*` as the pod logs in under declared ``role``: its projected token
        written as the kubelet writes it."""
        account = self.declared["roles"][role]["serviceAccount"]
        token = self.cluster.project(tmp_path / "secret-store" / role / "token", account, audience=self.declared["roles"][role]["audience"])
        return {
            "WORKBENCH_SECRET_STORE_ADDR": self.server.address,
            "WORKBENCH_SECRET_STORE_ROLE": f"client.{CLIENT_ID}.{role}",
            "WORKBENCH_SECRET_STORE_AUTH_MOUNT": self.auth_mount,
            "WORKBENCH_SECRET_STORE_TOKEN_FILE": str(token),
        }

    def viewer(self, tmp_path: Path) -> dict[str, str]:
        """The viewer's settings for signing media links with the declared key, logged in as its pod."""
        return {**self.settings(tmp_path, "viewer"), "VIEWER_MEDIA_LINK_TRANSIT": self.transit}

    def rotate(self, key: str) -> None:
        """What the store's operator does to rotate a transit key: its latest version signs from now on."""
        self.server.call("POST", f"{self.transit}/keys/{key}/rotate")

    def retire(self, key: str, below: int) -> None:
        """What the store's operator does to retire a transit key's versions under ``below``."""
        self.server.call("POST", f"{self.transit}/keys/{key}/config", {"min_decryption_version": below})

    def close(self) -> None:
        for mount in (self.database, f"{self.own}/kv", self.transit):
            self.server.root.delete(f"sys/mounts/{mount}")
        self.server.root.delete(f"sys/auth/{self.auth_mount}")
        for name in self.declared.get("policies", {}):
            self.server.root.delete(f"sys/policies/acl/client.{self.scope}.{name}")
