"""The DPoP proofs every replica of every service has accepted, recorded in the annotator's PostgreSQL (``dpop_proofs``,
`annotator/state/schema.sql`), so a proof used at one replica is refused at every other (RFC 9449 § 11.1).

A replica's own memory catches a proof replayed to that replica alone, and a service runs two or more of them behind
one route, so the record is shared: a proof's first use is an insert that the table's key refuses a second time
(``INSERT … ON CONFLICT DO NOTHING``, one round trip, no read). Each service records as a base role of its own
(``WORKBENCH_PROOFS_ROLE``), on a login the secret store issues it, which the release's migration grants INSERT and
DELETE on that table and a read of its expiry alone, which the sweep's ``WHERE`` needs: it may read no person's proof
and touch no other table. An expired row is swept by whichever replica's sweep falls due first (`SWEEP_SECONDS`).
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any, Final, Literal

import psycopg
from psycopg_pool import ConnectionPool, PoolTimeout
from pydantic import BaseModel

from workbench.governed.pooled import transaction, watched
from workbench.governed.secret_store import CONNECTION_LIFETIME_SECONDS, PoolLogin, PoolLogins


#: How long a new connection may take, and how long a request waits for a pooled one, before it answers 503.
CONNECT_TIMEOUT_S: Final = 2
#: The most connections one process holds to record proofs: every authenticated request records one, in one short
#: insert. The secret store's login allows twice this (`CONNECTION LIMIT 8`), for a pool's renewal overlap.
POOL_SIZE: Final = 4
#: How often one process sweeps the expired rows. Every replica sweeps, so the table holds about what all of them
#: accepted within twice the window, plus this.
SWEEP_SECONDS: Final = 60.0


class ProofRecordsUnavailable(RuntimeError):
    """The proofs' database could not be reached, or refused the statement: a proof whose first use cannot be recorded
    is not accepted, and the request answers 503."""


class ProofRecords(BaseModel):
    """Where a service records the proofs it accepts and who it logs in as: names only, the login issued at each
    connection."""

    host: str
    port: int
    database: str
    login: PoolLogin
    sslmode: Literal["disable", "verify-full"] = "verify-full"
    ca_file: Path | None = None
    application_name: str

    def kwargs(self, logins: PoolLogins) -> dict[str, Any]:
        """The libpq parameters of one new connection, with the login ``logins`` holds at that moment.

        Raises:
            psycopg.OperationalError: the secret store issued no login.
        """
        kwargs: dict[str, Any] = {
            "host": self.host,
            "port": self.port,
            "dbname": self.database,
            **logins.kwargs(),
            "sslmode": self.sslmode,
            "application_name": self.application_name,
            "connect_timeout": CONNECT_TIMEOUT_S,
            # One insert or one sweep: past two seconds the database is in trouble, and the request answers 503.
            "options": f"-c statement_timeout=2000{logins.role_option}",
        }
        if self.ca_file is not None:
            kwargs["sslrootcert"] = str(self.ca_file)
        return kwargs


_RECORD: Final = b"INSERT INTO dpop_proofs (person, jti, expires_at) VALUES (%s, %s, now() + make_interval(secs => %s)) ON CONFLICT DO NOTHING"
_SWEEP: Final = b"DELETE FROM dpop_proofs WHERE expires_at < now()"


class PostgresProofs:
    """The ``dpop_proofs`` table, on a small pool of this service's own role, opened at the first proof."""

    def __init__(self, records: ProofRecords, *, window_seconds: int, clock: Callable[[], float] = time.monotonic) -> None:
        """Raises:
        OSError: the secret store's CA file cannot be read."""
        name = f"proofs-{records.application_name}"
        logins = PoolLogins(records.login, pool=name)
        self._pool = watched(
            ConnectionPool(
                kwargs=lambda: records.kwargs(logins),
                min_size=0,
                max_size=POOL_SIZE,
                open=False,
                timeout=CONNECT_TIMEOUT_S,
                connection_class=logins.connection_class(),
                check=logins.check_login,
                max_lifetime=CONNECTION_LIFETIME_SECONDS,
                name=name,
            )
        )
        # A proof is good while its `iat` is within the window either side of now, so one first used now is replayable
        # until twice the window from now at most.
        self._kept = 2 * window_seconds
        self._clock = clock
        self._opened = False
        self._swept = clock()
        self._lock = threading.Lock()

    def first_use(self, person: str, jti: str) -> bool:
        """Record ``person``'s ``jti``; whether no replica recorded it before.

        Raises:
            ProofRecordsUnavailable: the database could not record it.
        """
        with self._lock:
            if not self._opened:
                self._pool.open(wait=False)
                self._opened = True
            sweep = self._clock() - self._swept >= SWEEP_SECONDS
            if sweep:
                self._swept = self._clock()
        try:
            try:
                return self._record(person, jti, sweep=sweep)
            except PoolTimeout:
                raise
            except psycopg.OperationalError:
                # One insert that met a connection ending under it is made once more on a fresh one before the store
                # counts as away; the key makes the second attempt safe.
                return self._record(person, jti, sweep=sweep)
        except psycopg.Error as exc:
            raise ProofRecordsUnavailable(f"the DPoP proofs' database did not record the proof: {' '.join(str(exc).split())}") from exc

    def _record(self, person: str, jti: str, *, sweep: bool) -> bool:
        with transaction(self._pool) as conn:
            recorded = conn.execute(_RECORD, (person, jti, self._kept)).rowcount == 1
            if sweep:
                conn.execute(_SWEEP)
            return recorded

    def close(self) -> None:
        with self._lock:
            if self._opened:
                self._pool.close()
                self._opened = False


__all__ = ["PostgresProofs", "ProofRecords", "ProofRecordsUnavailable"]
