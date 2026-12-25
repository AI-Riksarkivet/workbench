"""Every pooled PostgreSQL connection a service takes, and what it says of its statements, its waits and its pools.

The three pools (the annotator's state, the descriptors people set, the DPoP proofs) take a connection through
:func:`transaction` or :func:`atransaction` and make their connections of the classes `PoolLogins` answers, whose
cursors are the ones here. So each statement of a request or run being traced is a client span named by its operation and
its table, a wait for a connection that was one (:data:`_A_WAIT`) is a span apart from it, and the COMMIT or ROLLBACK
that ends the transaction is one too (its BEGIN is not: it is the pause before the first statement). One with no parent is
none.

A SPAN NEVER HOLDS A STATEMENT'S TEXT. The annotator composes a listing's SQL with its values as literals
(`annotator.state.task_query`), so what a span is named by is read from the fixed parts of a composed statement alone
(:func:`_fixed_text`), its literals and identifiers left out, and only an operation and a table are taken from them. The
library's own instrumentation (`opentelemetry-instrumentation-psycopg` 0.65b0, read and run on 2026-12-25) is not used:
it records `cursor.execute`'s whole text as `db.statement` with no way to leave it out, a composed literal's value
included, renders it a second time to do so, makes a span with no parent for each statement a pool's own checks and a
listening session send, and says nothing of the wait for a connection.

The pools' metrics are the standard's `db.client.connection.*`
(https://opentelemetry.io/docs/specs/semconv/database/database-metrics/), each pool by the name its owner gave it.
"""

from __future__ import annotations

import re
import time
from collections.abc import AsyncGenerator, Callable, Generator, Iterable, Mapping
from contextlib import AbstractAsyncContextManager, AbstractContextManager, AsyncExitStack, ExitStack, asynccontextmanager, contextmanager
from functools import lru_cache
from typing import Any, Final, Self, override
from weakref import WeakSet

import psycopg
from opentelemetry.metrics import CallbackOptions, Observation
from opentelemetry.trace import Span
from psycopg import sql
from psycopg.abc import Params, Query
from psycopg.rows import TupleRow
from psycopg_pool import AsyncConnectionPool, ConnectionPool, PoolTimeout

from workbench import signals


_POOL: Final = "db.client.connection.pool.name"
_STATE: Final = "db.client.connection.state"
_SYSTEM: Final = {"db.system.name": "postgresql"}
#: The boundaries of the wait histogram, in seconds: a free connection costs its check (under a millisecond beside the
#: database), and a wait ends at the pool's timeout (2 s, or psycopg's 30).
_WAITS: Final = (0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30)

#: From how long, in seconds, taking a connection was a wait a trace shows. A free one is taken in 80 to 240 us, its check
#: included (measured 2026-12-25), four times in a save: spans that explain no request. The histogram holds every one.
_A_WAIT: Final = 0.001

_WORD: Final = re.compile(r"\s*([A-Za-z]+)")
#: What a statement that begins with a WITH is named by: the first verb in it, which is its first common table's.
_VERB: Final = re.compile(r"\b(SELECT|INSERT|UPDATE|DELETE)\b", re.IGNORECASE)
#: A name with a parenthesis after it is a function where rows come from, and a table with its columns after an INTO.
_TABLE: Final = re.compile(r"\b(?:INTO\s+([a-z_][a-z0-9_]*)|(?:FROM|UPDATE)\s+(?:ONLY\s+)?([a-z_][a-z0-9_]*)\b(?!\s*\())", re.IGNORECASE)


def _fixed_text(query: Query | sql.Composable) -> str:
    """The parts of ``query`` its author wrote, without the values and names composed into it."""
    if isinstance(query, str):
        return query
    if isinstance(query, bytes):
        return query.decode("utf-8", "replace")
    if isinstance(query, sql.SQL):
        return query.as_string(None)
    if isinstance(query, sql.Composed):
        return " ? ".join(_fixed_text(part) for part in query)
    return "?"


@lru_cache(maxsize=512)
def _operation(text: str) -> tuple[str, str | None]:
    """The operation of a statement's fixed text, and the first table it names."""
    word = _WORD.match(text)
    operation = word.group(1).upper() if word is not None else "SQL"
    if operation == "WITH" and (verb := _VERB.search(text)) is not None:
        operation = verb.group(1).upper()
    table = _TABLE.search(text)
    return operation, (table.group(1) or table.group(2)).lower() if table is not None else None


@contextmanager
def _statement(query: Query, connection: psycopg.Connection[Any] | psycopg.AsyncConnection[Any]) -> Generator[None]:
    if not signals.traced():
        yield
        return
    operation, table = _operation(_fixed_text(query))
    said = {**_SYSTEM, "db.operation.name": operation, _POOL: str(getattr(connection, "pool_name", ""))}
    if table is not None:
        said["db.collection.name"] = table
    with signals.call(operation if table is None else f"{operation} {table}", said) as span:
        try:
            yield
        except psycopg.Error as exc:
            if exc.sqlstate is not None:
                span.set_attribute("db.response.status_code", exc.sqlstate)
            raise


class TracedCursor(psycopg.Cursor[TupleRow]):
    """A sync pool's cursor, each statement of a traced request a span."""

    @override
    def execute(self, query: Any, params: Params | None = None, *, prepare: bool | None = None, binary: bool | None = None) -> Self:
        with _statement(query, self.connection):
            return super().execute(query, params, prepare=prepare, binary=binary)


class TracedAsyncCursor(psycopg.AsyncCursor[TupleRow]):
    """An async pool's cursor, each statement of a traced request or run a span."""

    @override
    async def execute(
        self,
        query: Any,
        params: Params | None = None,
        *,
        prepare: bool | None = None,
        binary: bool | None = None,
    ) -> Self:
        with _statement(query, self.connection):
            return await super().execute(query, params, prepare=prepare, binary=binary)

    @override
    async def executemany(self, query: Query, params_seq: Iterable[Params], *, returning: bool = False) -> None:
        with _statement(query, self.connection):
            await super().executemany(query, params_seq, returning=returning)


#: The pools of this process, as its gauges report them.
_pools: Final[WeakSet[ConnectionPool[Any] | AsyncConnectionPool[Any]]] = WeakSet()


def _gauge(read: Callable[[Mapping[str, int]], Mapping[str | None, int]]) -> Callable[[CallbackOptions], Iterable[Observation]]:
    def observed(_options: CallbackOptions) -> list[Observation]:
        return [
            Observation(value, {_POOL: pool.name} if state is None else {_POOL: pool.name, _STATE: state})
            for pool in list(_pools)
            if not pool.closed
            for state, value in read(pool.get_stats()).items()
        ]

    return observed


def _report_pools(installed: signals.Installed) -> None:
    meter = installed.meter
    meter.create_observable_up_down_counter(
        "db.client.connection.count",
        [_gauge(lambda now: {"idle": now["pool_available"], "used": max(0, now["pool_size"] - now["pool_available"])})],
        unit="{connection}",
        description="Connections a pool holds, by whether one is in use.",
    )
    meter.create_observable_up_down_counter(
        "db.client.connection.max",
        [_gauge(lambda now: {None: now["pool_max"]})],
        unit="{connection}",
        description="The most connections a pool may hold.",
    )
    meter.create_observable_up_down_counter(
        "db.client.connection.pending_requests",
        [_gauge(lambda now: {None: now.get("requests_waiting", 0)})],
        unit="{request}",
        description="Requests waiting for a connection of a pool.",
    )
    for pool in list(_pools):
        _timed_out(installed, pool.name, 0)


def _timed_out(installed: signals.Installed, pool: str, times: int) -> None:
    installed.counter("db.client.connection.timeouts", "{timeout}", "Waits for a connection of a pool that ended with none.").add(times, {_POOL: pool})


signals.on_install(_report_pools)


def watched[P: (ConnectionPool[Any], AsyncConnectionPool[Any])](pool: P) -> P:
    """``pool``, reported by the process's pool metrics for as long as it is open."""
    _pools.add(pool)
    signals.record(lambda installed: _timed_out(installed, pool.name, 0))
    return pool


def pool_bound(failure: BaseException | None) -> signals.Bound | None:
    """The bound a request refused for ``failure`` met, where that was the wait for a pooled connection."""
    return signals.Bound.DATABASE_POOL if isinstance(failure, PoolTimeout) else None


@contextmanager
def _waiting(pool: ConnectionPool[Any] | AsyncConnectionPool[Any]) -> Generator[None]:
    """The wait for a connection of ``pool``, its check included, which sends a statement of its own that is no span."""
    began, started = time.time_ns(), time.perf_counter()
    failure: BaseException | None = None
    try:
        with signals.silent():
            yield
    except BaseException as exc:
        failure = exc
        if isinstance(exc, PoolTimeout):
            signals.record(lambda installed: _timed_out(installed, pool.name, 1))
        raise
    finally:
        waited = time.perf_counter() - started
        if waited >= _A_WAIT:
            signals.past_step("wait for a database connection", began, {**_SYSTEM, _POOL: pool.name}, ended_by=failure)
        failure = None  # the exception's own traceback holds this frame
        signals.record(
            lambda installed: installed.histogram(
                "db.client.connection.wait_time", "s", "How long a request waited for a connection of a pool, its check included.", _WAITS
            ).record(waited, {_POOL: pool.name})
        )


def _ending(pool: str, how: str) -> AbstractContextManager[Span]:
    return signals.call(how, {**_SYSTEM, "db.operation.name": how, _POOL: pool})


@contextmanager
def _within(opened: AbstractContextManager[object], pool: str) -> Generator[None]:
    opened.__enter__()
    try:
        yield
    except BaseException as exc:
        with _ending(pool, "ROLLBACK"):
            opened.__exit__(type(exc), exc, exc.__traceback__)
        raise
    with _ending(pool, "COMMIT"):
        opened.__exit__(None, None, None)


@asynccontextmanager
async def _awithin(opened: AbstractAsyncContextManager[object], pool: str) -> AsyncGenerator[None]:
    await opened.__aenter__()
    try:
        yield
    except BaseException as exc:
        with _ending(pool, "ROLLBACK"):
            await opened.__aexit__(type(exc), exc, exc.__traceback__)
        raise
    with _ending(pool, "COMMIT"):
        await opened.__aexit__(None, None, None)


@contextmanager
def transaction(pool: ConnectionPool[Any]) -> Generator[psycopg.Connection[TupleRow]]:
    """A connection of ``pool`` in one transaction, committed as the block ends and rolled back as it raises.

    Raises:
        PoolTimeout: no connection came within the pool's timeout.
    """
    with ExitStack() as held:
        with _waiting(pool):
            conn = held.enter_context(pool.connection())
        held.enter_context(_within(conn.transaction(), pool.name))
        yield conn


@asynccontextmanager
async def atransaction(pool: AsyncConnectionPool[Any]) -> AsyncGenerator[psycopg.AsyncConnection[TupleRow]]:
    """:func:`transaction` of an async pool.

    Raises:
        PoolTimeout: no connection came within the pool's timeout.
    """
    async with AsyncExitStack() as held:
        with _waiting(pool):
            conn = await held.enter_async_context(pool.connection())
        await held.enter_async_context(_awithin(conn.transaction(), pool.name))
        yield conn


__all__ = ["TracedAsyncCursor", "TracedCursor", "atransaction", "pool_bound", "transaction", "watched"]
