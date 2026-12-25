"""What one request asked of its sources, so that it asks each thing once, and several things at once.

A read checks each table it opens with the source: is it still the same table, may this person read it, what is its latest
version. Whoever asks that again within the request is given the first answer, so a door that opens a table in three places
asks its catalog once, and every part of the answer is of one version of it. A new request asks again: nothing here outlives
the one it was asked for.
"""

from __future__ import annotations

import contextvars
import threading
from collections.abc import Callable, Generator, Hashable, Iterable
from concurrent.futures import Future, ThreadPoolExecutor, wait
from contextlib import contextmanager
from typing import Any, Final

from workbench.lancekit.catalog import CALL_THREADS


#: How many tables one request, or one open of a dataset, asks its source about at once: more than a dataset commonly holds,
#: so they are one round of questions, and a quarter of the threads, so one of many tables leaves room for the others.
TABLES_AT_ONCE: Final = 8
#: The threads the tables are asked on: as many as the catalog-call threads, since an ask holds one catalog call at a time or
#: two and more would only wait there. An ask holds its thread only while its calls are waited for, each bounded
#: (`workbench.lancekit.catalog.bounded`), so a catalog that never answers holds none of these for good. Nothing run here
#: may wait for another thing run here.
_ASKS: Final = ThreadPoolExecutor(max_workers=CALL_THREADS, thread_name_prefix="table-ask")


class _Asked:
    """The answers one request was given, by what it asked."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._answers: dict[Hashable, Future[Any]] = {}

    def once[T](self, what: Hashable, ask: Callable[[], T]) -> T:
        with self._lock:
            answer = self._answers.get(what)
            mine = answer is None
            if answer is None:
                answer = self._answers[what] = Future()
        if mine:
            try:
                answer.set_result(ask())
            except BaseException as exc:
                with self._lock:
                    if self._answers.get(what) is answer:
                        del self._answers[what]
                answer.set_exception(exc)
        return answer.result()

    def told(self, what: Hashable, answer: object) -> None:
        known: Future[Any] = Future()
        known.set_result(answer)
        with self._lock:
            self._answers[what] = known


#: What the request the running code is part of asked, carried into the threads it reads on with its context.
_asked: contextvars.ContextVar[_Asked | None] = contextvars.ContextVar("one_read", default=None)


@contextmanager
def one_read() -> Generator[None]:
    """The block is one read: what it asks through :func:`once` is asked once. Part of the read around it, where there is
    one."""
    if _asked.get() is not None:
        yield
        return
    token = _asked.set(_Asked())
    try:
        yield
    finally:
        _asked.reset(token)


def once[T](what: Hashable, ask: Callable[[], T]) -> T:
    """What ``ask`` answers the first time this read asks ``what``, and the same again after that. One that comes while it is
    asked waits for it, and is told the failure it raises; one that comes after a failure asks again. Outside a read, asked
    every time."""
    read = _asked.get()
    return ask() if read is None else read.once(what, ask)


def told(what: Hashable, answer: object) -> None:
    """This read knows the answer to ``what``, from something else it asked."""
    if (read := _asked.get()) is not None:
        read.told(what, answer)


def at_once[K, T](asks: Iterable[tuple[K, Callable[[], T]]]) -> dict[K, T | BaseException]:
    """What each of ``asks`` answers, or the failure it raises, :data:`TABLES_AT_ONCE` of them at a time, each in the caller's
    context (its trace, its token and its read). Every one is waited for, so nothing outlives the call."""
    asks = list(asks)
    if len(asks) == 1:
        ((name, only),) = asks
        try:
            return {name: only()}
        except Exception as exc:
            return {name: exc}
    slots = threading.Semaphore(TABLES_AT_ONCE)

    def run(ask: Callable[[], T]) -> T:
        try:
            return ask()
        finally:
            slots.release()

    under_way: dict[K, Future[T]] = {}
    for name, ask in asks:
        slots.acquire()
        context = contextvars.copy_context()
        under_way[name] = _ASKS.submit(lambda ask=ask, context=context: context.run(run, ask))
    wait(under_way.values())
    return {name: future.exception() or future.result() for name, future in under_way.items()}


__all__ = ["TABLES_AT_ONCE", "at_once", "once", "one_read", "told"]
