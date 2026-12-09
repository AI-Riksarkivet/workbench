"""The workbench's database takes no password login for the workbench's roles: each pod logs in on a login the secret
store issues it, which the store drops when its lease ends.

A real PostgreSQL that requires a password for every login, as the platform's does, provisioned by the PostgreSQL
fixture's own script (`deploy/fixtures/postgres/chart/files/provision.sql`, with the fixture's values) as its Job runs
it; a real OpenBao holding the workbench's objects as `deploy/openbao-client.yaml` declares them (`tests.openbao`), its
database engine pointed at this server. The database starts as the image before schema revisions left it (its tables
made by the annotator role, which owned the database, `services/annotator/tests/fixtures/schema_before_revisions.sql`);
the provisioning converges, the release's migration Job runs on the migrator's issued login, and with no other step the
migrator owns every table and the annotator's issued login can alter and drop none. The annotator then serves the
project made before and a new one over HTTP on its issued login, and the viewer's descriptor reads and its proof
recorder's first uses work on theirs. The development OpenFGA, which connects as one fixed user, serves on that user's
password as the store's static role rotates it, read by its sidecar's own script
(`deploy/fixtures/openfga/chart/files/pgpass.sh`), with no restart, until the release's pre-delete hook ends it
(`files/retire-login.sql`).
"""

from __future__ import annotations

import json
import os
import socket
import subprocess
import time
from collections.abc import Iterator
from pathlib import Path
from string import Template
from typing import Any

import httpx
import psycopg
import pytest
import yaml
from fastapi.testclient import TestClient
from psycopg import sql
from psycopg_pool import ConnectionPool

from annotator.core.config import MigrateSettings, get_annotator_settings
from annotator.projects.models import ProjectState, TaskState
from annotator.state.migrate import migrate
from tests.identity import ServiceAccountIssuer
from tests.openbao import OpenBaoServer, WorkbenchStore, openbao_binary
from tests.openfga import openfga_binary
from tests.postgres import PostgresServer, postgres_tree, server_env
from viewer.core.config import ViewerSettings
from workbench.descriptors import PostgresDescriptors
from workbench.governed.proof_records import PostgresProofs
from workbench.governed.secret_store import PoolLogin, PoolLogins, StoreLogin


ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / "deploy" / "fixtures" / "postgres" / "chart"
BEFORE_REVISIONS = ROOT / "services" / "annotator" / "tests" / "fixtures" / "schema_before_revisions.sql"
PGPASS = ROOT / "deploy" / "fixtures" / "openfga" / "chart" / "files" / "pgpass.sh"
RETIRE = ROOT / "deploy" / "fixtures" / "openfga" / "chart" / "files" / "retire-login.sql"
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
    variables = {
        **{name: values[name] for name in ("database", "migrator", "annotator", "reader", "fga", "issuer")},
        "recorders": ",".join(values["recorders"]),
        "issuer_password_file": str(password),
    }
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
    bases = [values["migrator"], values["annotator"], values["reader"], *values["recorders"]]
    with psycopg.connect(host="127.0.0.1", port=server.port, user=server.user, password=SUPERUSER_PASSWORD, dbname="annotator") as conn:
        rows = conn.execute(
            "SELECT r.rolname, b.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member JOIN pg_roles b ON b.oid = m.roleid"
            " WHERE b.rolname = ANY(%s) AND NOT r.rolname = ANY(%s)",
            (bases, [*bases, values["issuer"]]),
        ).fetchall()
    return {str(login): str(base) for login, base in rows}


def _as_the_image_before_revisions_left_it(server: PostgresServer, values: dict[str, Any]) -> None:
    """The database as the image before schema revisions left it on the estate: owned by the annotator role, which made
    every table at its start, holding a project."""
    schema = Template(BEFORE_REVISIONS.read_text()).substitute(
        project_states=", ".join(f"'{s}'" for s in ProjectState), task_states=", ".join(f"'{s}'" for s in TaskState)
    )
    project = {"project_id": "before", "tenant": "local", "slug": "before", "state": "draft"}
    annotator = sql.Identifier(values["annotator"])
    with psycopg.connect(host="127.0.0.1", port=server.port, user=server.user, password=SUPERUSER_PASSWORD, dbname=values["database"], autocommit=True) as conn:
        conn.execute(sql.SQL("ALTER DATABASE {} OWNER TO {}").format(sql.Identifier(values["database"]), annotator))
    with psycopg.connect(host="127.0.0.1", port=server.port, user=server.user, password=SUPERUSER_PASSWORD, dbname=values["database"], autocommit=True) as conn:
        conn.execute(sql.SQL("SET ROLE {}").format(annotator))
        conn.execute(schema.encode())
        conn.execute(
            "INSERT INTO projects (project_id, tenant, state, created_at, document) VALUES ('before', 'local', 'draft', now(), %s)", (json.dumps(project),)
        )


#: Every object in the database a role owns: relations of every kind, functions, types, schemas, and the database.
_OWNED = """
SELECT format('relation %%s.%%s', c.relnamespace::regnamespace, c.relname) FROM pg_class c WHERE c.relowner = to_regrole(%(role)s)
UNION ALL SELECT format('function %%s', p.oid::regprocedure) FROM pg_proc p WHERE p.proowner = to_regrole(%(role)s)
UNION ALL SELECT format('type %%s', t.oid::regtype) FROM pg_type t WHERE t.typowner = to_regrole(%(role)s)
UNION ALL SELECT format('schema %%s', n.nspname) FROM pg_namespace n WHERE n.nspowner = to_regrole(%(role)s)
UNION ALL SELECT format('database %%s', d.datname) FROM pg_database d WHERE d.datdba = to_regrole(%(role)s)
"""


def _ddl_refused(server: PostgresServer, store: WorkbenchStore, values: dict[str, Any], tmp_path: Path) -> dict[str, bool]:
    """Whether the annotator's issued login, acting as the annotator as a pod does, is refused each change of the schema
    (a table's, a function's, a sequence's, a trigger, a temporary table) and each write of the revision the Job keeps.
    The writes name no row, so a privilege granted would show as a statement admitted, not as data changed."""
    login = store.settings(tmp_path, "annotator")
    logins = PoolLogins(
        PoolLogin(
            store=StoreLogin(
                address=login["WORKBENCH_SECRET_STORE_ADDR"],
                role=login["WORKBENCH_SECRET_STORE_ROLE"],
                auth_mount=login["WORKBENCH_SECRET_STORE_AUTH_MOUNT"],
                token_file=Path(login["WORKBENCH_SECRET_STORE_TOKEN_FILE"]),
            ),
            logins=f"{store.database}/creds/annotator",
            role=values["annotator"],
        )
    )
    statements = {
        "alter": "ALTER TABLE tasks ADD COLUMN planted text",
        "drop": "DROP TABLE drafts",
        "create": "CREATE TABLE planted (id int)",
        "schema": "CREATE SCHEMA planted",
        "truncate": "TRUNCATE drafts",
        "trigger": "CREATE TRIGGER planted BEFORE UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()",
        "replace function": "CREATE OR REPLACE FUNCTION annotator_drop_superseded(base text) RETURNS void LANGUAGE sql AS 'SELECT 1'",
        # Replacing a function needs CREATE on its schema as well as its ownership; altering one needs its ownership alone.
        "alter function": "ALTER FUNCTION annotator_drop_superseded(text) SET work_mem = '64kB'",
        "alter sequence": "ALTER SEQUENCE descriptor_revisions RESTART",
        "temporary table": "CREATE TEMPORARY TABLE planted (id int)",
        "insert revision": "INSERT INTO schema_revision (revision, digest, applied_at) SELECT 2, '', now() WHERE false",
        "update revision": "UPDATE schema_revision SET revision = revision + 1 WHERE false",
        "delete revision": "DELETE FROM schema_revision WHERE false",
    }
    refused: dict[str, bool] = {}
    for name, statement in statements.items():
        with psycopg.connect(
            host="127.0.0.1", port=server.port, dbname=values["database"], options=f"-c role={values['annotator']}", autocommit=True, **logins.kwargs()
        ) as conn:
            try:
                conn.execute(statement.encode())
                refused[name] = False
            except psycopg.errors.InsufficientPrivilege:
                refused[name] = True
    return refused


def test_the_workbench_serves_on_issued_logins_and_its_roles_take_no_password(
    database: PostgresServer, openbao: OpenBaoServer, cluster: ServiceAccountIssuer, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    url = f"postgresql://{{{{username}}}}:{{{{password}}}}@127.0.0.1:{database.port}/annotator?sslmode=disable"
    store = WorkbenchStore(openbao, cluster, databases={"annotator": url})
    try:
        values = _provision(database, store, tmp_path)
        _as_the_image_before_revisions_left_it(database, values)
        _provision(database, store, tmp_path)  # converges again, as on every upgrade
        address = {
            "ANNOTATOR_STATE_HOST": "127.0.0.1",
            "ANNOTATOR_STATE_PORT": str(database.port),
            "ANNOTATOR_STATE_DATABASE": values["database"],
            "ANNOTATOR_STATE_SSLMODE": "disable",
        }
        # The release's migration Job, on the login the store issues its own ServiceAccount as the migrator.
        migrated = migrate(
            MigrateSettings.model_validate(
                {
                    **address,
                    "ANNOTATOR_STATE_LOGINS": f"{store.database}/creds/migrator",
                    "ANNOTATOR_STATE_ROLE": values["migrator"],
                    "ANNOTATOR_MIGRATE_REQUEST_ROLE": values["annotator"],
                    "ANNOTATOR_STATE_DESCRIPTOR_READER": values["reader"],
                    "ANNOTATOR_STATE_PROOF_RECORDERS": values["recorders"],
                    **store.settings(tmp_path, "migrate"),
                }
            )
        )
        refused = _ddl_refused(database, store, values, tmp_path)
        state = {
            **address,
            "ANNOTATOR_STATE_LOGINS": f"{store.database}/creds/annotator",
            "ANNOTATOR_STATE_ROLE": values["annotator"],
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
                "WORKBENCH_PROOFS_HOST": "127.0.0.1",
                "WORKBENCH_PROOFS_PORT": str(database.port),
                "WORKBENCH_PROOFS_DATABASE": values["database"],
                "WORKBENCH_PROOFS_SSLMODE": "disable",
                "WORKBENCH_PROOFS_LOGINS": f"{store.database}/creds/proofs-viewer",
                "WORKBENCH_PROOFS_ROLE": "proofs_viewer",
                **store.settings(tmp_path, "viewer"),
            }
        )
        reads = viewer.descriptor_reads()
        records = viewer.proof_records("viewer")
        assert reads is not None and records is not None
        descriptors = PostgresDescriptors(reads)
        proofs = PostgresProofs(records, window_seconds=60)
        with TestClient(app) as client:
            try:
                before = client.get("/projects/before")
                created = client.post("/projects", json={"tenant": "local", "slug": "letters"})
                unset = descriptors.revision("scans~nothing")
                recorded = (proofs.first_use("keycloak~gina", "a-proof"), proofs.first_use("keycloak~gina", "a-proof"))
                logins = _issued(database, values)
                # The store ends every login before its lease does, as its operator's revoke or a lease's end does: the
                # pods go on, each on a new login, with no restart.
                openbao.call("POST", f"sys/leases/revoke-prefix/{store.database}/creds")
                again = client.post("/projects", json={"tenant": "local", "slug": "letters-again"})
                still_unset = descriptors.revision("scans~nothing")
                recorded_again = proofs.first_use("keycloak~gina", "another-proof")
            finally:
                descriptors.close()
                proofs.close()
        renewed = _issued(database, values)
        with psycopg.connect(host="127.0.0.1", port=database.port, user=database.user, password=SUPERUSER_PASSWORD, dbname="annotator") as conn:
            owners = {row[0] for row in conn.execute("SELECT tableowner FROM pg_tables WHERE schemaname = 'public'").fetchall()}
            annotator_owns = [row[0] for row in conn.execute(_OWNED, {"role": values["annotator"]}).fetchall()]
            # Set a password on a base role as a DBA might by mistake: it still logs in as nobody.
            conn.execute(f"ALTER ROLE \"{values['reader']}\" PASSWORD 'guessable'".encode())
            conn.commit()
        refused_logins = {role: _refused(database, role, "guessable") for role in (values["migrator"], values["annotator"], values["reader"])}
    finally:
        get_annotator_settings.cache_clear()
        store.close()

    assert migrated.revision is not None
    assert [name for name, was_refused in refused.items() if not was_refused] == []
    assert (owners, annotator_owns) == ({values["migrator"]}, [])
    assert (before.status_code, created.status_code, again.status_code) == (200, 201, 201), (before.text, created.text, again.text)
    assert (unset, still_unset) == (None, None)
    assert (recorded, recorded_again) == ((True, False), True)
    assert set(logins.values()) == set(renewed.values()) == {values["annotator"], values["reader"], "proofs_viewer"}
    assert not set(logins) & set(renewed)
    assert refused_logins == {values["migrator"]: True, values["annotator"]: True, values["reader"]: True}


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
    sidecar: subprocess.Popen[bytes] | None = None
    try:
        values = _provision(database, store, tmp_path)
        # The login as a leased read left it, its password expired; the provisioning converges it on the next upgrade,
        # since the store's rotation sets a password and no expiry.
        with psycopg.connect(host="127.0.0.1", port=database.port, user=database.user, password=SUPERUSER_PASSWORD, dbname="postgres") as conn:
            conn.execute(f"ALTER ROLE \"{values['fga']}\" VALID UNTIL '2000-01-01'".encode())
        _provision(database, store, tmp_path)
        # The store's shortest rotation (5 s, measured on OpenBao 2.2.0: "rotation_period must be 5 seconds or more").
        store.write_static_roles(rotation_period="5s")
        login = store.settings(tmp_path, "openfga")
        pgpass = tmp_path / "pgpass"
        sidecar_env = {
            "PATH": f"{Path(openbao_binary()).parent}:{os.environ.get('PATH', '')}",
            "HOME": str(tmp_path),
            "BAO_ADDR": login["WORKBENCH_SECRET_STORE_ADDR"],
            "STORE_AUTH_MOUNT": login["WORKBENCH_SECRET_STORE_AUTH_MOUNT"],
            "STORE_ROLE": login["WORKBENCH_SECRET_STORE_ROLE"],
            "STORE_TOKEN_FILE": login["WORKBENCH_SECRET_STORE_TOKEN_FILE"],
            "STORE_CREDS": f"{store.database}/static-creds/openfga",
            "PGPASS_FILE": str(pgpass),
            "PGPASS_USER": values["fga"],
        }

        def written() -> str:
            return pgpass.read_text().strip().rsplit(":", 1)[1] if pgpass.exists() else ""

        def start(poll: int) -> tuple[subprocess.Popen[bytes], str]:
            pgpass.unlink(missing_ok=True)
            process = subprocess.Popen(  # noqa: S603 - the fixture's own script
                ["/bin/sh", str(PGPASS)], env={**sidecar_env, "STORE_POLL": str(poll)}, stdout=subprocess.DEVNULL, stderr=(tmp_path / "pgpass.log").open("ab")
            )
            deadline = time.monotonic() + 30
            while not written() and time.monotonic() < deadline:
                time.sleep(0.1)
            return process, written()

        # A scheduled rotation is read soon past the store's ttl, long before the sidecar's poll would come round.
        sidecar, scheduled = start(poll=60)
        read_at = time.monotonic()
        while written() == scheduled and time.monotonic() < read_at + 30:
            time.sleep(0.1)
        scheduled_after = time.monotonic() - read_at
        sidecar.terminate()
        sidecar.wait(timeout=10)
        # The declared hour again, from a rotation now, so no rotation queued under the 5 s period lands later.
        store.write_static_roles()
        openbao.call("POST", f"{store.database}/rotate-role/openfga")

        sidecar, first = start(poll=1)
        # Before anything logs in on it: the password the store set admits the login.
        assert not _refused(database, values["fga"], first, values["fga"])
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
        # The store sets a password out of schedule, as on a restart of its own: the server's next login is refused
        # until the running sidecar reads the new one.
        openbao.call("POST", f"{store.database}/rotate-role/openfga")
        deadline = time.monotonic() + 30
        while written() == first and time.monotonic() < deadline:
            time.sleep(0.1)
        second = written()
        time.sleep(2)  # past the server's connection lifetime: every connection now is a new one
        after = [httpx.post(f"{api}/stores", json={"name": f"after-rotation-{n}"}, timeout=10).status_code for n in range(3)]
        first_refused = _refused(database, values["fga"], first, values["fga"])
        second_admitted = not _refused(database, values["fga"], second, values["fga"])
        # The release's pre-delete hook: as the login, on the password the store last set, it ends that password.
        subprocess.run(  # noqa: S603 - argv is a literal around the pinned binary
            [str(database.tree / "bin" / "psql"), "-X", "-q", "-v", "ON_ERROR_STOP=1", uri, "-f", str(RETIRE)],
            env={**server_env(database.tree), "PGPASSFILE": str(pgpass)},
            check=True,
            capture_output=True,
        )
        retired = _refused(database, values["fga"], second, values["fga"])
    finally:
        for process in (server, sidecar):
            if process is not None:
                process.terminate()
                process.wait(timeout=10)
        store.close()

    # The store's rotation queue ticks every 5 s, so a rotation lands up to that past its ttl, and the read one second
    # after; a sidecar that waited for its poll would read at 60 s.
    assert scheduled_after < 12, (scheduled_after, (tmp_path / "pgpass.log").read_text()[-2000:])
    assert before == 201
    assert first and second and first != second, (tmp_path / "pgpass.log").read_text()[-2000:]
    assert after == [201, 201, 201], (tmp_path / "openfga.log").read_text()[-2000:]
    assert (first_refused, second_admitted, retired) == (True, True, True)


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
