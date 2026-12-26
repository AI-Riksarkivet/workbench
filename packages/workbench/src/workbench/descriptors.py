"""The descriptors people set, as every service reads them (`workbench.lancekit.registry`).

A person who may write every table a descriptor names sets it through the annotator's door
(`annotator.api.v1.endpoints.descriptors`), which keeps one record per dataset in its own PostgreSQL (``descriptors``,
`annotator/state/schema.sql`). Every service resolves a dataset's descriptor the same way, through one seam
(:class:`DescriptorStore`): the viewer and search read the table as a role of their own that may only select from it, on
a login the secret store issues them (``WORKBENCH_DESCRIPTORS_*``), and the annotator on its own state login. A record names,
for each table, the identity its source gave it when the record was set, so a table made again under the same name does
not inherit it.
"""

from __future__ import annotations

import threading
from datetime import datetime
from pathlib import Path
from typing import Any, Final, Literal, Protocol

import psycopg
from psycopg_pool import ConnectionPool, PoolTimeout
from pydantic import BaseModel, Field

from workbench.governed.pooled import transaction, watched
from workbench.governed.secret_store import CONNECTION_LIFETIME_SECONDS, PoolLogin, PoolLogins
from workbench.lancekit.descriptor import Declared
from workbench.lancekit.suggestion import Answers


class PersonDescriptor(BaseModel):
    """One dataset's descriptor as a person set it: their answers, what they built, the identity each named table had."""

    dataset: str
    source: str
    answers: Answers
    declared: Declared
    #: Each table the descriptor names, with the identity its source gave it (a lakehouse's ``sjobod.uuid``), or ``None``
    #: for a source that gives none.
    tables: dict[str, str | None]
    #: The digest of the pipeline's stamp it overrode when it was set (`workbench.lancekit.descriptor.stamp_digest`), or
    #: ``None`` where none stood: what tells that the pipeline stamped the dataset anew since.
    stamp: str | None = None
    set_by: str
    set_at: datetime
    #: Counts the saves of this dataset's record, so a reader tells a changed record from the one it holds.
    revision: int = Field(ge=1)


class DescriptorStore(Protocol):
    """Where a dataset's person-set descriptor is read from."""

    def read(self, dataset: str) -> PersonDescriptor | None:
        """The dataset's record, or ``None`` when nobody set one."""
        ...

    def revision(self, dataset: str) -> int | None:
        """The record's revision alone (``None`` when nobody set one): what a reader holding it asks to tell it is current."""
        ...

    def close(self) -> None:
        """Release what the store holds open."""
        ...


class DescriptorReads(BaseModel):
    """Where a service reads the descriptors table and who it logs in as: names only, the login issued at each connection."""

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
            # A read of one row: past two seconds the database is in trouble, and the read is answered without it.
            "options": f"-c statement_timeout=2000 -c default_transaction_read_only=on{logins.role_option}",
        }
        if self.ca_file is not None:
            kwargs["sslrootcert"] = str(self.ca_file)
        return kwargs


#: How long a new connection to the descriptors' database may take, and how long a read waits for a pooled one.
CONNECT_TIMEOUT_S: Final = 2
#: The most connections one process holds to read descriptors: a read is one row, and is made when a dataset is opened
#: and when its record is checked, so a few serve every caller.
POOL_SIZE: Final = 2


class PostgresDescriptors:
    """The descriptors table, read one row at a time on a small pool of this service's own role, opened at the first read
    so a service that never reads one connects to nothing. Every failure to reach the database is a `psycopg.Error`
    (the pool's own timeout among them): the registry decides what a service answers then."""

    def __init__(self, reads: DescriptorReads) -> None:
        name = f"descriptors-{reads.application_name}"
        logins = PoolLogins(reads.login, pool=name)
        self._pool = watched(
            ConnectionPool(
                kwargs=lambda: reads.kwargs(logins),
                min_size=0,
                max_size=POOL_SIZE,
                open=False,
                timeout=CONNECT_TIMEOUT_S,
                connection_class=logins.connection_class(),
                # A connection whose login the store dropped early is found when it is handed out, and replaced, as one a
                # database restart ended is.
                check=logins.check_login,
                # A connection lives no longer than the login it was made with is used for new ones (`PoolLogins`).
                max_lifetime=CONNECTION_LIFETIME_SECONDS,
                name=name,
            )
        )
        self._opened = False
        self._lock = threading.Lock()

    def _row(self, sql: bytes, dataset: str) -> tuple[object, ...] | None:
        with self._lock:
            if not self._opened:
                self._pool.open(wait=False)
                self._opened = True
        try:
            return self._read(sql, dataset)
        except PoolTimeout:
            raise
        except psycopg.OperationalError:
            # One read that met a connection ending under it is made once more on a fresh one before the store counts
            # as away.
            return self._read(sql, dataset)

    def _read(self, sql: bytes, dataset: str) -> tuple[object, ...] | None:
        with transaction(self._pool) as conn:
            return conn.execute(sql, (dataset,)).fetchone()

    def close(self) -> None:
        with self._lock:
            if self._opened:
                self._pool.close()
                self._opened = False

    def read(self, dataset: str) -> PersonDescriptor | None:
        row = self._row(b"SELECT document FROM descriptors WHERE dataset = %s", dataset)
        return None if row is None else PersonDescriptor.model_validate(row[0])

    def revision(self, dataset: str) -> int | None:
        row = self._row(b"SELECT revision FROM descriptors WHERE dataset = %s", dataset)
        return None if row is None or not isinstance(row[0], int) else row[0]


__all__ = ["DescriptorReads", "DescriptorStore", "PersonDescriptor", "PostgresDescriptors"]
