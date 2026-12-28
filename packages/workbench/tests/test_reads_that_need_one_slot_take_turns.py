"""What finds the slot it needs taken waits in line on the event loop (`workbench.build_slots.in_turn`): it is asked once more,
in the order it came, and never while it waits, since what is asked may read before it takes the slot."""

from __future__ import annotations

import asyncio

import pytest

from workbench import build_slots
from workbench.build_slots import BuildSlots, CallerGone, in_turn


def test_each_waiter_is_asked_again_once_in_the_order_it_came_and_one_that_left_never(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(build_slots, "TURN_EVERY", 0.001)
    slots = BuildSlots("scan", 1)
    asked: list[int] = []
    left: set[int] = set()

    async def wait(who: int) -> int:
        async def ask() -> int:
            asked.append(who)
            with slots.acquire():
                await asyncio.sleep(0.002)
                return who

        async def gone() -> bool:
            return who in left

        return await in_turn(ask, gone)

    async def main() -> list[int | BaseException]:
        with slots.acquire():
            waiting = [asyncio.ensure_future(wait(who)) for who in range(8)]
            while len(asked) < 8:
                await asyncio.sleep(0)
            left.add(3)
            with pytest.raises(CallerGone):
                await waiting[3]
        return await asyncio.gather(*waiting, return_exceptions=True)

    answers = asyncio.run(main())

    assert [who for who in answers if isinstance(who, int)] == [0, 1, 2, 4, 5, 6, 7]
    assert asked == [*range(8), 0, 1, 2, 4, 5, 6, 7]
