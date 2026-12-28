"""A timed read (`workbench.lancekit.timed_reads`) has one time from its start: its steps and its waits in line share it, and what
a model takes is not of it."""

from __future__ import annotations

import asyncio
import threading

import pytest

from workbench.build_slots import TURN_SECONDS
from workbench.exceptions import ServiceUnavailableError
from workbench.lancekit.timed_reads import READ_SECONDS, TimedReads


class _Clock:
    now = 0.0

    def __call__(self) -> float:
        return self.now

    def on(self, seconds: float) -> None:
        self.now += seconds


def test_a_step_after_ones_that_took_the_reads_time_is_given_up_and_never_begun() -> None:
    clock, begun = _Clock(), threading.Event()
    read = TimedReads(1, clock).of("this search")

    read.within(lambda: clock.on(READ_SECONDS))
    with pytest.raises(ServiceUnavailableError, match="this search took longer than 16 s and was given up"):
        read.within(begun.set)
    assert not begun.wait(0.5)  # A step begun would be on its own thread, and tell of itself there.


def test_a_read_that_joins_anothers_waits_no_longer_than_its_own_time() -> None:
    clock = _Clock()
    read = TimedReads(1, clock).of("this search")
    clock.on(READ_SECONDS)

    async def anothers() -> None:
        await asyncio.sleep(2)

    async def asked() -> None:
        with pytest.raises(ServiceUnavailableError, match="this search took longer than 16 s and was given up"):
            await read.shared(anothers, apart=-TURN_SECONDS)

    asyncio.run(asked())


def test_what_a_model_takes_is_not_of_the_reads_time() -> None:
    clock = _Clock()
    read = TimedReads(1, clock).of("this search")

    with read.apart():
        clock.on(READ_SECONDS)

    assert read.within(lambda: threading.Event().wait(0.05)) is False


def test_a_wait_in_line_is_of_the_reads_time() -> None:
    clock, answers = _Clock(), threading.Event()
    reads = TimedReads(1, clock)
    read, taken = reads.of("this search"), reads.slots.acquire()

    async def left() -> bool:
        """Asked while the read waits in line: its time passes there, and the slot comes free."""
        clock.on(READ_SECONDS)
        taken.release()
        return False

    with pytest.raises(ServiceUnavailableError, match="this search took longer than 16 s and was given up"):
        asyncio.run(read.run(lambda: answers.wait(2), left))
    answers.set()
