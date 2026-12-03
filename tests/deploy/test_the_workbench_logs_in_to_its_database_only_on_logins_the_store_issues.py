"""The workbench's database takes no password login for the workbench's roles: each pod logs in on a login the secret
store issues it, which the store drops when its lease ends.

A real PostgreSQL that requires a password for every login, as the platform's does, provisioned by the PostgreSQL
fixture's own script (`deploy/fixtures/postgres/chart/files/provision.sql`, with the fixture's values) as its Job runs
it; a real OpenBao holding the workbench's objects as `deploy/openbao-client.yaml` declares them (`tests.openbao`), its
database engine pointed at this server. The annotator serves a project over HTTP on its issued login, and the viewer's
descriptor reads work on theirs. The development OpenFGA, which connects as one fixed user, serves on that user's
password as the store rotates it, read by its sidecar's own script (`deploy/fixtures/openfga/chart/files/pgpass.sh`).
"""

from __future__ import annotations

import os
import socket
import subprocess
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx
import psycopg
import pytest
import yaml
from fastapi.testclient import TestClient
from psycopg_pool import ConnectionPool

from annotator.core.config import get_annotator_settings
from tests.identity import ServiceAccountIssuer
from tests.openbao import OpenBaoServer, WorkbenchStore, openbao_binary
from tests.openfga import openfga_binary
from tests.postgres import PostgresServer, postgres_tree, server_env
from viewer.core.config import ViewerSettings
from workbench.descriptors import PostgresDescriptors
from workbench.governed.secret_store import PoolLogin, PoolLogins, StoreLogin


ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / "deploy" / "fixtures" / "postgres" / "chart"
PGPASS = ROOT / "deploy" / "fixtures" / "openfga" / "chart" / "files" / "pgpass.sh"
SUPERUSER_PASSWORD = "the-platform-dba"


@pytest.fixture
def database(tmp_path: Path) -> Iterator[PostgresServer]:
    (tmp_path / "postgres").mkdir()
    server = PostgresServer(postgres_tree(), tmp_path / "postgres", password=SUPERUSER_PASSWORD)
    yield server
    server.close()


def _provision(server: PostgresServer, store: WorkbenchStore, tmp_path: Path) -> dict[str, Any]:
    """Run the fixture's provisioning as its Job does: psql as the superuser, the issuer's password read from the store
    into a file."""
    values = yaml.safe_load((FIXTURE / "values.yaml").read_text())["workbench"]
    password = tmp_path / "issuer-password"
    password.write_text(store.issuer_passwords[values["database"]])
    variables = {**{name: values[name] for name in ("database", "owner", "reader", "fga", "issuer")}, "issuer_password_file": str(password)}
    subprocess.run(  # noqa: S603 - argv is a literal around the pinned binary
        [
            str(server.tree / "bin" / "psql"),
            "-h", "127.0.0.1", "-p", str(server.port), "-U", server.user, "-d", "postgres", "-X", "-q",
            *(arg for name, value in variables.items() for arg in ("-v", f"{name}={value}")),
            "-f", str(FIXTURE / "files" / "provision.sql"),
        ],
        env={**server_env(server.tree), "PGPASSWORD": SUPERUSER_PASSWORD},
        check=True,
        capture_output=True,
    )  # fmt: skip
    return values


def _refused(server: PostgresServer, role: str, password: str, database: str = "annotator") -> bool:
    try:
        with psycopg.connect(host="127.0.0.1", port=server.port, user=role, password=password, dbname=database, connect_timeout=5):
            return False
    except psycopg.OperationalError:
        return True


def _issued(server: PostgresServer, values: dict[str, Any]) -> dict[str, str]:
    """Each login role the store has issued and not yet dropped, with the base role it is a member of."""
    with psycopg.connect(host="127.0.0.1", port=server.port, user=server.user, password=SUPERUSER_PASSWORD, dbname="annotator") as conn:
        rows = conn.execute(
            "SELECT r.rolname, b.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member JOIN pg_roles b ON b.oid = m.roleid"
            " WHERE b.rolname = ANY(%s) AND r.rolname <> %s",
            ([values["owner"], values["reader"]], values["issuer"]),
        ).fetchall()
    return {str(login): str(base) for login, base in rows}


def test_the_workbench_serves_on_issued_logins_and_its_roles_take_no_password(
    database: PostgresServer, openbao: OpenBaoServer, cluster: ServiceAccountIssuer, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    url = f"postgresql://{{{{username}}}}:{{{{password}}}}@127.0.0.1:{database.port}/annotator?sslmode=disable"
    store = WorkbenchStore(openbao, cluster, databases={"annotator": url})
    try:
        values = _provision(database, store, tmp_path)
        _provision(database, store, tmp_path)  # converges again, as on every upgrade
        state = {
            "ANNOTATOR_STATE_HOST": "127.0.0.1",
            "ANNOTATOR_STATE_PORT": str(database.port),
            "ANNOTATOR_STATE_DATABASE": values["database"],
            "ANNOTATOR_STATE_SSLMODE": "disable",
            "ANNOTATOR_STATE_LOGINS": f"{store.database}/creds/annotator",
            "ANNOTATOR_STATE_ROLE": values["owner"],
            "ANNOTATOR_STATE_DESCRIPTOR_READER": values["reader"],
            **store.settings(tmp_path, "annotator"),
        }
        for name, value in state.items():
            monkeypatch.setenv(name, value)
        get_annotator_settings.cache_clear()
        from annotator.main import app

        viewer = ViewerSettings.model_validate(
            {
                "WORKBENCH_SOURCES": [{"kind": "tables", "name": "scans", "uri": str(tmp_path / "scans.lance")}],
                "WORKBENCH_DESCRIPTORS_HOST": "127.0.0.1",
                "WORKBENCH_DESCRIPTORS_PORT": str(database.port),
                "WORKBENCH_DESCRIPTORS_DATABASE": values["database"],
                "WORKBENCH_DESCRIPTORS_SSLMODE": "disable",
                "WORKBENCH_DESCRIPTORS_LOGINS": f"{store.database}/creds/descriptor-reader",
                "WORKBENCH_DESCRIPTORS_ROLE": values["reader"],
                **store.settings(tmp_path, "viewer"),
            }
        )
        reads = viewer.descriptor_reads()
        assert reads is not None
        descriptors = PostgresDescriptors(reads)
        with TestClient(app) as client:
            try:
                created = client.post("/projects", json={"tenant": "local", "slug": "letters"})
                ready = client.get("/readyz")
                unset = descriptors.revision("scans~nothing")
                logins = _issued(database, values)
                # The store ends every login before its lease does, as its operator's revoke or a lease's end does: the
                # pods go on, each on a new login, with no restart.
                openbao.call("POST", f"sys/leases/revoke-prefix/{store.database}/creds")
                again = client.post("/projects", json={"tenant": "local", "slug": "letters-again"})
                still_unset = descriptors.revision("scans~nothing")
            finally:
                descriptors.close()
        renewed = _issued(database, values)
        with psycopg.connect(host="127.0.0.1", port=database.port, user=database.user, password=SUPERUSER_PASSWORD, dbname="annotator") as conn:
            owners = {row[0] for row in conn.execute("SELECT tableowner FROM pg_tables WHERE schemaname = 'public'").fetchall()}
            # Set a password on a base role as a DBA might by mistake: it still logs in as nobody.
            conn.execute(f"ALTER ROLE \"{values['reader']}\" PASSWORD 'guessable'".encode())
            conn.commit()
        refused = {role: _refused(database, role, "guessable") for role in (values["owner"], values["reader"])}
    finally:
        get_annotator_settings.cache_clear()
        store.close()

    assert (created.status_code, again.status_code) == (201, 201), (created.text, again.text)
    assert ready.json()["components"]["descriptor_reader"] == "granted"
    assert (unset, still_unset) == (None, None)
    assert set(logins.values()) == set(renewed.values()) == {values["owner"], values["reader"]}
    assert not set(logins) & set(renewed)
    assert owners == {values["owner"]}
    assert refused == {values["owner"]: True, values["reader"]: True}


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def test_openfga_serves_on_a_password_the_store_rotates(
    database: PostgresServer, openbao: OpenBaoServer, cluster: ServiceAccountIssuer, tmp_path: Path
) -> None:
    url = f"postgresql://{{{{username}}}}:{{{{password}}}}@127.0.0.1:{database.port}/annotator?sslmode=disable"
    store = WorkbenchStore(openbao, cluster, databases={"annotator": url})
    server: subprocess.Popen[bytes] | None = None
    try:
        values = _provision(database, store, tmp_path)
        login = store.settings(tmp_path, "openfga")
        pgpass = tmp_path / "pgpass"
        sidecar = {
            "PATH": f"{Path(openbao_binary()).parent}:{os.environ.get('PATH', '')}",
            "HOME": str(tmp_path),
            "BAO_ADDR": login["WORKBENCH_SECRET_STORE_ADDR"],
            "STORE_AUTH_MOUNT": login["WORKBENCH_SECRET_STORE_AUTH_MOUNT"],
            "STORE_ROLE": login["WORKBENCH_SECRET_STORE_ROLE"],
            "STORE_TOKEN_FILE": login["WORKBENCH_SECRET_STORE_TOKEN_FILE"],
            "STORE_LOGINS": f"{store.database}/creds/openfga",
            "PGPASS_FILE": str(pgpass),
            "PGPASS_USER": values["fga"],
        }

        def rotate() -> str:
            subprocess.run(["/bin/sh", str(PGPASS), "--once"], env=sidecar, check=True, capture_output=True)  # noqa: S603 - the fixture's own script
            return pgpass.read_text().strip().rsplit(":", 1)[1]

        first = rotate()
        uri = f"postgres://{values['fga']}@127.0.0.1:{database.port}/{values['fga']}?sslmode=disable"
        env = {"PATH": os.environ.get("PATH", ""), "HOME": str(tmp_path), "PGPASSFILE": str(pgpass)}
        binary = openfga_binary()
        subprocess.run([binary, "migrate", "--datastore-engine=postgres", f"--datastore-uri={uri}"], env=env, check=True, capture_output=True)  # noqa: S603
        http = _free_port()
        server = subprocess.Popen(  # noqa: S603 - argv is a literal around the pinned binary
            [
                binary, "run", "--datastore-engine=postgres", f"--datastore-uri={uri}", f"--http-addr=127.0.0.1:{http}",
                f"--grpc-addr=127.0.0.1:{_free_port()}", "--playground-enabled=false", "--metrics-enabled=false",
                "--log-level=warn", "--datastore-conn-max-lifetime=1s", "--datastore-conn-max-idle-time=1s",
            ],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=(tmp_path / "openfga.log").open("wb"),
        )  # fmt: skip
        api = f"http://127.0.0.1:{http}"
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            try:
                if httpx.get(f"{api}/healthz", timeout=1).status_code == 200:
                    break
            except httpx.TransportError:
                time.sleep(0.1)
        before = httpx.post(f"{api}/stores", json={"name": "before-rotation"}, timeout=10).status_code
        second = rotate()
        time.sleep(2)  # past the server's connection lifetime: every connection now is a new one
        after = [httpx.post(f"{api}/stores", json={"name": f"after-rotation-{n}"}, timeout=10).status_code for n in range(3)]
        with psycopg.connect(host="127.0.0.1", port=database.port, user=database.user, password=SUPERUSER_PASSWORD, dbname="postgres") as conn:
            expires = conn.execute("SELECT rolvaliduntil IS NOT NULL FROM pg_roles WHERE rolname = %s", (values["fga"],)).fetchone()
        first_refused = _refused(database, values["fga"], first, values["fga"])
        second_admitted = not _refused(database, values["fga"], second, values["fga"])
    finally:
        if server is not None:
            server.terminate()
            server.wait(timeout=10)
        store.close()

    assert before == 201
    assert first != second
    assert after == [201, 201, 201], (tmp_path / "openfga.log").read_text()[-2000:]
    assert expires == (True,)
    assert (first_refused, second_admitted) == (True, True)


def test_a_pooled_connection_idle_past_its_login_is_never_handed_out(
    database: PostgresServer, openbao: OpenBaoServer, cluster: ServiceAccountIssuer, tmp_path: Path
) -> None:
    url = f"postgresql://{{{{username}}}}:{{{{password}}}}@127.0.0.1:{database.port}/annotator?sslmode=disable"
    store = WorkbenchStore(openbao, cluster, databases={"annotator": url})
    now = [time.monotonic()]
    try:
        values = _provision(database, store, tmp_path)
        login = store.settings(tmp_path, "viewer")
        logins = PoolLogins(
            PoolLogin(
                store=StoreLogin(
                    address=login["WORKBENCH_SECRET_STORE_ADDR"],
                    role=login["WORKBENCH_SECRET_STORE_ROLE"],
                    auth_mount=login["WORKBENCH_SECRET_STORE_AUTH_MOUNT"],
                    token_file=Path(login["WORKBENCH_SECRET_STORE_TOKEN_FILE"]),
                ),
                logins=f"{store.database}/creds/descriptor-reader",
                role=values["reader"],
            ),
            clock=lambda: now[0],
        )
        pool = ConnectionPool(
            kwargs=lambda: {"host": "127.0.0.1", "port": database.port, "dbname": values["database"], **logins.kwargs()},
            min_size=1,
            max_size=1,
            open=False,
            connection_class=logins.connection_class(),
            check=logins.check_login,
        )
        pool.open(wait=True, timeout=10)
        try:
            with pool.connection() as conn:
                first = conn.execute("SELECT pg_backend_pid(), session_user").fetchone()
            # The declared lease (15 minutes) passes while the connection idles in the pool; the store has not yet
            # dropped the login, but the next transaction on it could outlive it.
            now[0] += 15 * 60
            with pool.connection(timeout=10) as conn:
                second = conn.execute("SELECT pg_backend_pid(), session_user").fetchone()
        finally:
            pool.close()
    finally:
        store.close()

    assert first is not None and second is not None
    assert second[0] != first[0]
    assert second[1] != first[1]
