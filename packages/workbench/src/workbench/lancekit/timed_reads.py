"""How long a text search or a list of the rows most like one may read, and how many of them a pod runs at once.

Lance bounds no read of a store that stopped answering, and none can be stopped from outside. So each step of such a read
(its tables' opens, its ranking, its rows' cells) runs on a thread of a pool of its own, and its caller waits
:data:`READ_SECONDS` for them all: a hung store holds these threads and no thread that answers requests, nor one a
catalog's calls take (`workbench.lancekit.catalog.bounded`). A step takes a slot before its thread and holds it until it
ends, whoever waits: past the pool's threads a step is refused, never queued. One given up runs on, so a table that was slow to
open is held open for whoever asks next.
"""

from __future__ import annotations

import contextvars
import time
from collections.abc import Awaitable, Callable
from concurrent.futures import ThreadPoolExecutor
from typing import Final

from starlette.concurrency import run_in_threadpool

from workbench.build_slots import BuildSlots, in_turn
from workbench.exceptions import ServiceUnavailableError
from workbench.signals import Bound


#: How many steps run at once in a pod, those given up and not ended among them.
READS: Final = 16
#: How long a caller waits for one read's steps in all: past the 15 s of a scan inside one
#: (`workbench.lancekit.scans.FILTER_SECONDS`), which then says itself what would help, and with a wait in line
#: (`workbench.build_slots.TURN_SECONDS`) within the 20 s the app waits.
READ_SECONDS: Final = 16.0


class TimedReads:
    """``capacity`` steps at once, of every timed read of a pod. It starts no thread before its first."""

    def __init__(self, capacity: int = READS) -> None:
        self.slots = BuildSlots("search", capacity, Bound.SEARCHES)
        self.threads = ThreadPoolExecutor(capacity, thread_name_prefix="search-read")

    def of(self, doing: str) -> TimedRead:
        """One read, which ``doing`` names where it is refused."""
        return TimedRead(self, doing)


class TimedRead:
    """One read's steps, which share its time. What it waits for between them (a model, a turn in line) is not of it."""

    def __init__(self, reads: TimedReads, doing: str) -> None:
        self._reads, self._doing, self._left = reads, doing, READ_SECONDS

    def within[T](self, step: Callable[[], T]) -> T:
        """What ``step`` answers, on a thread of the pool and in the caller's context.

        Raises:
            BuildsBusy: Every slot is taken.
            ServiceUnavailableError: The read's time is up.
        """
        slot, context = self._reads.slots.acquire(), contextvars.copy_context()

        def held() -> T:
            with slot:
                return context.run(step)

        try:
            answer = self._reads.threads.submit(held)
        except RuntimeError:  # The process is ending, and its pools take nothing more.
            slot.release()
            raise
        began = time.monotonic()
        try:
            return answer.result(timeout=max(0.0, self._left))
        except TimeoutError as exc:
            if answer.done():
                raise  # The step's own.
            told = f"{self._doing} took longer than {READ_SECONDS:g} s and was given up; its storage may be slow to answer: try again"
            raise ServiceUnavailableError(told) from exc
        finally:
            self._left -= time.monotonic() - began

    async def run[T](self, step: Callable[[], T], gone: Callable[[], Awaitable[bool]]) -> T:
        """:meth:`within` for a caller on the event loop, in its turn where every slot is taken (`workbench.build_slots.in_turn`)."""
        return await in_turn(lambda: run_in_threadpool(lambda: self.within(step)), gone)


__all__ = ["READS", "READ_SECONDS", "TimedRead", "TimedReads"]
