"""The one way a service bounds an expensive build: a fixed number of slots, taken without waiting.

A build that holds memory or a CPU for seconds (a derived view's read, a decode of stored media) takes a slot first. A slot is
taken with a non-blocking acquire, so a burst is REFUSED rather than queued: the caller gets 503 with ``Retry-After``
and its thread returns at once. Queueing would hold a threadpool thread per waiter for as long as the queue ahead took,
exhausting the pool while ``/livez`` stays green.

A page may ask two of one slot at once: a filter changed is read by its list and by its map. :func:`in_turn` lets the later
ask again for a moment, on the event loop, so it holds no thread.
"""

from __future__ import annotations

import asyncio
import threading
import time
from collections.abc import Awaitable, Callable
from typing import Final

from workbench.exceptions import ServiceUnavailableError
from workbench.signals import Bound


#: How long a refused caller is told to wait before asking again, in seconds.
RETRY_AFTER = 5
#: How long a request asks again for a taken slot before it is refused, and how often, in seconds.
TURN_SECONDS: Final = 3.0
TURN_EVERY: Final = 0.05


class BuildsBusy(ServiceUnavailableError):
    """Every slot is taken: the caller should retry, not wait."""

    def __init__(self, what: str, capacity: int, bound: Bound | None = None) -> None:
        super().__init__(f"all {capacity} {what} build slots are busy; try again shortly", headers={"Retry-After": str(RETRY_AFTER)}, bound=bound)


class BuildSlot:
    """One acquired slot, released explicitly or by leaving the ``with`` block."""

    def __init__(self, owner: BuildSlots) -> None:
        self._owner = owner
        self._held = True

    def release(self) -> None:
        if self._held:
            self._held = False
            self._owner.release()

    def __enter__(self) -> BuildSlot:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.release()


class BuildSlots:
    """``capacity`` slots for builds of ``what``, a refusal of one counted under ``bound`` (`derive`, which exports no
    telemetry, names none)."""

    def __init__(self, what: str, capacity: int, bound: Bound | None = None) -> None:
        if capacity < 1:
            raise ValueError(f"a build needs at least one slot, not {capacity}")
        self.what = what
        self.capacity = capacity
        self.bound = bound
        self._slots = threading.BoundedSemaphore(capacity)

    def acquire(self) -> BuildSlot:
        """Take a slot or refuse. Never blocks.

        Raises:
            BuildsBusy: All ``capacity`` slots are taken.
        """
        if not self._slots.acquire(blocking=False):
            raise BuildsBusy(self.what, self.capacity, self.bound)
        return BuildSlot(self)

    def release(self) -> None:
        self._slots.release()


async def in_turn[T](ask: Callable[[], Awaitable[T]]) -> T:
    """What ``ask`` answers, asked again while the slot it needs is taken, for :data:`TURN_SECONDS` at most.

    Raises:
        BuildsBusy: The slot stayed taken.
    """
    until = time.monotonic() + TURN_SECONDS
    while True:
        try:
            return await ask()
        except BuildsBusy:
            if time.monotonic() >= until:
                raise
        await asyncio.sleep(TURN_EVERY)


__all__ = ["RETRY_AFTER", "BuildSlot", "BuildSlots", "BuildsBusy", "in_turn"]
