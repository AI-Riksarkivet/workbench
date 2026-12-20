"""The pinned PostgreSQL server on loopback, for the offline suites that hold the annotator's state.

The server tree is the one the Dagger module pins (`.dagger/main.go`'s `PostgresImage`), assembled by
`scripts/postgres-server.sh`: `dagger call test` mounts it and names it in `WORKBENCH_POSTGRES_DIR`, and `make postgres`
exports it to `.localbin/postgres`. Missing, the fixture fails rather than skips, so a lane without it reports the gap.

One server per xdist worker, on a free loopback port with trust authentication (nothing beyond the loopback reaches it)
and durability off (`fsync`): a test's data lives as long as the test. A server given a ``password`` is the platform's
shape instead: every login takes a password (SCRAM-SHA-256), the superuser's included. Every test takes a database of
its own on it (`StateDatabase`), so no test reads another's rows.
"""

from __future__ import annotations

import os
import signal
import subprocess
import time
import uuid
from pathlib import Path

import psycopg

from tests.loopback import free_port, listens


def postgres_tree() -> Path:
    """The pinned server tree, from `WORKBENCH_POSTGRES_DIR` or `.localbin/postgres`; a missing one fails the test."""
    tree = Path(os.environ.get("WORKBENCH_POSTGRES_DIR") or Path(__file__).resolve().parent.parent / ".localbin" / "postgres")
    if not os.access(tree / "bin" / "postgres", os.X_OK):
        raise RuntimeError(f"no PostgreSQL server tree at {tree}: `make postgres` exports the pinned one")
    return tree


def server_env(tree: Path) -> dict[str, str]:
    """The environment the tree's binaries run in: the shared libraries it carries, ahead of the host's."""
    return {**os.environ, "LD_LIBRARY_PATH": str(tree / "deps")}


class PostgresServer:
    """One PostgreSQL process over a fresh data directory. PostgreSQL takes only a port number, so it is started on a
    free one and counted as started once that very process listens on it (`tests.loopback`): a server that found the port
    taken by another process ends, and is started again on another port, at most three times."""

    user = "postgres"

    def __init__(self, tree: Path, workdir: Path, *, password: str | None = None) -> None:
        env = server_env(tree)
        data = workdir / "data"
        self.tree = tree
        self.password = password
        auth = ["--auth=trust"]
        if password is not None:
            (workdir / "superuser").write_text(password)
            auth = ["--auth=scram-sha-256", f"--pwfile={workdir / 'superuser'}"]
        subprocess.run(  # noqa: S603 - argv is a literal around the pinned binary
            [str(tree / "bin" / "initdb"), "-D", str(data), "-U", self.user, *auth, "--encoding=UTF8", "--locale=C", "--no-sync"],
            env=env,
            check=True,
            capture_output=True,
        )
        failures: list[str] = []
        for attempt in range(3):
            port = free_port()
            log = workdir / f"postgres-{attempt}.log"
            process = subprocess.Popen(  # noqa: S603 - argv is a literal around the pinned binary
                [
                    str(tree / "bin" / "postgres"),
                    "-D",
                    str(data),
                    "-p",
                    str(port),
                    "-c",
                    "listen_addresses=127.0.0.1",
                    # No socket file: its path would sit under the test's temp dir, past the 107-byte limit.
                    "-c",
                    "unix_socket_directories=",
                    "-c",
                    "fsync=off",
                    "-c",
                    "full_page_writes=off",
                    "-c",
                    "synchronous_commit=off",
                    "-c",
                    "max_connections=200",
                ],
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=log.open("wb"),
            )
            deadline = time.monotonic() + 30
            while process.poll() is None and time.monotonic() < deadline:
                try:
                    with psycopg.connect(host="127.0.0.1", port=port, user=self.user, password=password, dbname="postgres", connect_timeout=1):
                        # An answer alone may be another worker's server on the port this one could not bind.
                        if listens(process.pid, port):
                            self._process, self.port = process, port
                            return
                    time.sleep(0.05)
                except psycopg.OperationalError:
                    time.sleep(0.05)
            process.kill()
            process.wait(timeout=10)
            failures.append(log.read_text(errors="replace")[-2000:] or f"no connection on 127.0.0.1:{port} within 30 s")
        raise RuntimeError(f"PostgreSQL did not start: {failures}")

    def create_database(self) -> str:
        """A database of one test's own."""
        name = f"test_{uuid.uuid4().hex}"
        with psycopg.connect(host="127.0.0.1", port=self.port, user=self.user, password=self.password, dbname="postgres", autocommit=True) as conn:
            conn.execute(f'CREATE DATABASE "{name}"'.encode())
        return name

    def close(self) -> None:
        # A fast shutdown (SIGINT): it ends the sessions still open, where SIGTERM's smart one waits for every client, a
        # connection pool an app left idle among them.
        self._process.send_signal(signal.SIGINT)
        self._process.wait(timeout=20)


class StateDatabase:
    """One test's database on the worker's server, named as the annotator's settings name it, with the roles the
    platform's DBA makes for it (`deploy/fixtures/postgres/chart/files/provision.sql`): the request role the annotator's
    sessions act as, and the migrator that owns the database and may take over what the request role owns. Every
    session logs in as the loopback superuser and acts as one of them (`-c role=`), so the service runs with the request
    role's privileges alone. ``migrated``, the release's migration has run on it (`annotator.state.migrate`), as it has
    before any pod of a release starts."""

    def __init__(self, server: PostgresServer, *, migrated: bool = True) -> None:
        self.host = "127.0.0.1"
        self.port = server.port
        self.user = server.user
        self.password = server.password
        self.database = server.create_database()
        suffix = self.database.removeprefix("test_")
        self.request_role = f"annotator_{suffix}"
        self.migrator_role = f"migrator_{suffix}"
        with self.connect() as conn:
            conn.execute(f'CREATE ROLE "{self.request_role}" NOLOGIN'.encode())
            conn.execute(f'CREATE ROLE "{self.migrator_role}" NOLOGIN'.encode())
            conn.execute(f'GRANT "{self.request_role}" TO "{self.migrator_role}" WITH INHERIT TRUE, SET FALSE'.encode())
            conn.execute(f'ALTER DATABASE "{self.database}" OWNER TO "{self.migrator_role}"'.encode())
            conn.execute(f'REVOKE TEMPORARY ON DATABASE "{self.database}" FROM PUBLIC'.encode())
            conn.execute(f'GRANT TEMPORARY ON DATABASE "{self.database}" TO "{self.migrator_role}"'.encode())
        if migrated:
            self.migrate()

    def connect(self) -> psycopg.Connection[tuple[object, ...]]:
        """A session of this database's as the superuser, committing each statement."""
        return psycopg.connect(host=self.host, port=self.port, user=self.user, password=self.password, dbname=self.database, autocommit=True)

    def reader(self) -> str:
        """A role of this database's own that logs in and holds no privilege, as the platform makes the role the viewer
        and search read the descriptors people set as; the release's migration grants it what it may read."""
        role = f"reader_{self.database.removeprefix('test_')}"[:63]
        with self.connect() as conn:
            conn.execute(f'CREATE ROLE "{role}" LOGIN'.encode())
        return role

    def recorder(self, service: str) -> str:
        """A role of this database's own that logs in and holds no privilege, as the platform makes the role a service
        records the DPoP proofs it accepts as; the release's migration grants it what recording takes."""
        role = f"proofs_{service}_{self.database.removeprefix('test_')}"[:63]
        with self.connect() as conn:
            conn.execute(f'CREATE ROLE "{role}" LOGIN'.encode())
        return role

    def migrate_env(self, *, reader: str | None = None) -> dict[str, str]:
        """The migration Job's settings for this database, acting as its migrator."""
        return {
            **self.env(),
            "ANNOTATOR_STATE_ROLE": self.migrator_role,
            "ANNOTATOR_MIGRATE_REQUEST_ROLE": self.request_role,
            **({"ANNOTATOR_STATE_DESCRIPTOR_READER": reader} if reader is not None else {}),
        }

    def migrate(self, *, reader: str | None = None, recorders: list[str] | None = None) -> None:
        """Run the release's migration on this database, as its Job does."""
        from annotator.core.config import MigrateSettings  # noqa: PLC0415 - the annotator's, imported by the suites that hold its state
        from annotator.state.migrate import migrate  # noqa: PLC0415

        recorded = {} if recorders is None else {"ANNOTATOR_STATE_PROOF_RECORDERS": recorders}
        migrate(MigrateSettings.model_validate(self.migrate_env(reader=reader) | recorded))

    def env(self) -> dict[str, str]:
        """The annotator's state settings for this database: a loopback server, so no TLS and no password, every session
        acting as the request role."""
        return {
            "ANNOTATOR_STATE_HOST": self.host,
            "ANNOTATOR_STATE_PORT": str(self.port),
            "ANNOTATOR_STATE_DATABASE": self.database,
            "ANNOTATOR_STATE_USER": self.user,
            "ANNOTATOR_STATE_ROLE": self.request_role,
            "ANNOTATOR_STATE_SSLMODE": "disable",
        }
