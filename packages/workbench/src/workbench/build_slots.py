"""The one way a service bounds an expensive build: a fixed number of slots, taken without waiting.

A build that holds memory or a CPU for seconds (a derived view's read, a decode of stored media) takes a slot first. A slot is
taken with a non-blocking acquire, so a burst is REFUSED rather than queued: the caller gets 503 with ``Retry-After``
and its thread returns at once. Queueing would hold a threadpool thread per waiter for as long as the queue ahead took,
exhausting the pool while ``/livez`` stays green.

A page may ask two of one slot at once: a filter changed is read by its list and by its map. :func:`in_turn` lets the later
wait in line for a moment, on the event loop, so it holds no thread; it is asked again once the slot is free and nobody is
before it, since what is asked may read before it takes the slot.
"""

from __future__ import annotations

import asyncio
import threading
import time
from collections.abc import Awaitable, Callable, Generator
from contextlib import contextmanager
from typing import Final

from workbench.exceptions import ServiceUnavailableError
from workbench.signals import Bound


#: How long a refused caller is told to wait before asking again, in seconds.
RETRY_AFTER = 5
#: How long a request waits in line for a taken slot before it is refused, and how often it looks, in seconds.
TURN_SECONDS: Final = 3.0
TURN_EVERY: Final = 0.05


class BuildsBusy(ServiceUnavailableError):
    """Every slot is taken: the caller should retry, not wait. ``slots`` are those a caller may wait in line for."""

    def __init__(self, what: str, capacity: int, bound: Bound | None = None, slots: BuildSlots | None = None) -> None:
        self.slots = slots
        super().__init__(f"all {capacity} {what} build slots are busy; try again shortly", headers={"Retry-After": str(RETRY_AFTER)}, bound=bound)


class CallerGone(ServiceUnavailableError):
    """The caller's client went away while it waited: nobody reads this answer."""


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
        self._lock = threading.Lock()
        self._taken = 0
        self._line: list[object] = []

    def acquire(self) -> BuildSlot:
        """Take a slot or refuse. Never blocks.

        Raises:
            BuildsBusy: All ``capacity`` slots are taken.
        """
        with self._lock:
            if self._taken == self.capacity:
                raise BuildsBusy(self.what, self.capacity, self.bound, self)
            self._taken += 1
        return BuildSlot(self)

    def release(self) -> None:
        with self._lock:
            self._taken -= 1

    @contextmanager
    def in_line(self) -> Generator[Callable[[], bool]]:
        """A place in the line for a slot: whether one is free for it now, nobody who came before still waiting for it."""
        place = object()

        def turn() -> bool:
            with self._lock:
                return self._taken < self.capacity and place in self._line[: self.capacity]

        with self._lock:
            self._line.append(place)
        try:
            yield turn
        finally:
            with self._lock:
                self._line.remove(place)


async def in_turn[T](ask: Callable[[], Awaitable[T]], gone: Callable[[], Awaitable[bool]]) -> T:
    """What ``ask`` answers, asked again in its turn where the slot it needs is taken, for :data:`TURN_SECONDS` at most.

    Raises:
        BuildsBusy: The slot stayed taken.
        CallerGone: The caller left (``gone``) while it waited in line.
    """
    until = time.monotonic() + TURN_SECONDS
    try:
        return await ask()
    except BuildsBusy as busy:
        refused = busy
    if refused.slots is None:
        raise refused
    with refused.slots.in_line() as turn:
        while time.monotonic() < until:
            await asyncio.sleep(TURN_EVERY)
            if await gone():
                raise CallerGone("the caller went away")
            if turn():
                try:
                    return await ask()
                except BuildsBusy as busy:
                    refused = busy
    raise refused


__all__ = ["RETRY_AFTER", "BuildSlot", "BuildSlots", "BuildsBusy", "CallerGone", "in_turn"]
