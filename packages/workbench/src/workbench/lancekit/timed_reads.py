"""How long a text search or a list of the rows most like one may read, and how many of them a pod runs at once.

Lance bounds no read of a store that stopped answering, and none can be stopped from outside. So each step of such a read
(its tables' opens, its ranking and its rows' cells) runs on a thread of a pool of its own, and its caller waits
:data:`READ_SECONDS` for them all, its waits in line for a thread among them: a hung store holds these threads and none that answers requests.
(A filter's scan also keeps the one thread of `workbench.lancekit.scans.in_scan_slot`, as it does anywhere.) A step takes a
slot before its thread and holds it until it ends, whoever waits: past the pool's threads a step is refused, never queued
on one. One given up runs on, so a table that was slow to open is held open for whoever asks next.
"""

from __future__ import annotations

import asyncio
import contextvars
import threading
import time
from collections.abc import Awaitable, Callable, Generator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from typing import Final

from starlette.concurrency import run_in_threadpool

from workbench.build_slots import TURN_SECONDS, BuildsBusy, BuildSlots, in_turn
from workbench.exceptions import ServiceUnavailableError
from workbench.signals import Bound


#: How many steps run at once in a pod, those given up and not ended among them.
READS: Final = 16
#: How long a caller waits for one read, from its start and but for the models it asks: with a last wait in line begun just
#: before it is up (`workbench.build_slots.TURN_SECONDS`) within the 20 s the app waits.
READ_SECONDS: Final = 16.0
#: What a read given up is told would help, and one that a filter narrowed: its filter's scan may be what took the time.
SLOW_STORE: Final = "its storage may be slow to answer: try again"
SLOW_FILTER: Final = "filter by a column with an index, or try again: its storage may be slow to answer"
#: What a read is told where every slot is held by one given up. It is answered with no time to ask again, since a client
#: that did so by itself would keep the person waiting to be told.
SILENT_STORE: Final = (
    "as many searches as run at once wait for storage that has not answered them in time, of this source or another read here: try again later"
)


class TimedReads:
    """``capacity`` steps at once, of every timed read of a pod, timed by ``clock``. It starts no thread before its first."""

    def __init__(self, capacity: int = READS, clock: Callable[[], float] = time.monotonic) -> None:
        self.slots = BuildSlots("search", capacity, Bound.SEARCHES)
        self.clock = clock
        self._threads = ThreadPoolExecutor(capacity, thread_name_prefix="search-read")
        self._lock = threading.Lock()
        self._given_up = 0

    def of(self, doing: str) -> TimedRead:
        """One read, begun now, which ``doing`` names where it is refused."""
        return TimedRead(self, doing)

    def answer[T](self, step: Callable[[], T], seconds: float) -> T:
        """What ``step`` answers within ``seconds``, on a thread of the pool and in the caller's context.

        Raises:
            BuildsBusy: Every slot is taken.
            ServiceUnavailableError: Every slot is held by a step that was given up (:data:`SILENT_STORE`): no turn in line would come.
            GivenUp: ``seconds`` passed.
        """
        if seconds <= 0:
            raise GivenUp  # Not begun, where it would hold a slot for nobody.
        try:
            slot = self.slots.acquire()
        except BuildsBusy:
            if self._given_up >= self.slots.capacity:
                raise ServiceUnavailableError(SILENT_STORE, bound=Bound.SEARCHES) from None
            raise
        context = contextvars.copy_context()

        def held() -> T:
            with slot:
                return context.run(step)

        try:
            answer = self._threads.submit(held)
        except RuntimeError:  # The process is ending, and its pools take nothing more.
            slot.release()
            raise
        try:
            return answer.result(timeout=seconds)
        except TimeoutError:
            if answer.done():
                return answer.result()  # It ended as the wait did, or the error is the step's own.
        self._count(1)
        answer.add_done_callback(lambda _: self._count(-1))
        raise GivenUp

    def _count(self, by: int) -> None:
        with self._lock:
            self._given_up += by


class GivenUp(Exception):
    """A step's time passed."""


class TimedRead:
    """One read's steps, which share its time: their waits in line are of it, and what a model takes (:meth:`apart`) is not."""

    def __init__(self, reads: TimedReads, doing: str) -> None:
        self._reads, self.doing = reads, doing
        self._until = reads.clock() + READ_SECONDS

    def within[T](self, step: Callable[[], T], *, helps: str = SLOW_STORE) -> T:
        """What ``step`` answers in what is left of the read's time (:meth:`TimedReads.answer`).

        Raises:
            BuildsBusy: Every slot is taken.
            ServiceUnavailableError: The read's time is up, or the storage answers nobody (:data:`SILENT_STORE`).
        """
        try:
            return self._reads.answer(step, self._until - self._reads.clock())
        except GivenUp:
            raise self._late(helps) from None

    async def run[T](self, step: Callable[[], T], gone: Callable[[], Awaitable[bool]]) -> T:
        """:meth:`within` for a caller on the event loop, in its turn where every slot is taken (`workbench.build_slots.in_turn`)."""
        return await in_turn(lambda: run_in_threadpool(lambda: self.within(step)), gone)

    async def shared[T](self, ask: Callable[[], Awaitable[T]], *, apart: float = 0.0) -> T:
        """What ``ask`` answers, which may be another caller's read of the same (`workbench.lancekit.answers`), begun with that
        one's time: waited for as long as this read may take, a last wait in line and ``apart`` for a model's time among it.

        Raises:
            ServiceUnavailableError: This read's time is up.
        """
        try:
            async with asyncio.timeout(max(0.0, self._until - self._reads.clock()) + TURN_SECONDS + apart) as own:
                return await ask()
        except TimeoutError:
            if own.expired():
                raise self._late(SLOW_STORE) from None
            raise

    def _late(self, helps: str) -> ServiceUnavailableError:
        return ServiceUnavailableError(f"{self.doing} took longer than {READ_SECONDS:g} s and was given up; {helps}")

    @contextmanager
    def apart(self) -> Generator[None]:
        """What is waited for meanwhile has a time of its own, and is not of the read's."""
        began = self._reads.clock()
        try:
            yield
        finally:
            self._until += self._reads.clock() - began


__all__ = ["READS", "READ_SECONDS", "SILENT_STORE", "SLOW_FILTER", "SLOW_STORE", "TimedRead", "TimedReads"]
