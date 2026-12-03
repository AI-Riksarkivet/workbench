"""A driver's heartbeat (`flows.runner.keep_lease`), on a clock and a sleep the test states, so no test waits on a real one.

The driver's behaviour against a real database (one refused renewal survived, a lost lease stopping the step) is
`test_a_run_outlives_its_driver.py`'s.
"""

from __future__ import annotations

import asyncio

from flows.runner import LeaseSchedule, keep_lease


LEASE = 3.0
TICK = LEASE / 3


def test_renewals_that_answer_after_most_of_a_tick_are_each_asked_a_tick_apart_and_inside_the_lease() -> None:
    """A loaded database answers each renewal 0.9 of a tick after it was asked: the next is still asked a tick after the
    last was ASKED, not after it answered, and each may wait longer than that answer takes, so the driver keeps its run."""
    now = 0.0
    asked: list[tuple[float, float]] = []

    async def sleep(seconds: float) -> None:
        nonlocal now
        now += seconds

    async def renew(may_wait: float) -> bool:
        nonlocal now
        asked.append((now, may_wait))
        now += 0.9 * TICK
        return True

    kept = asyncio.run(
        keep_lease(LeaseSchedule(lease_seconds=LEASE, confirmed=0.0, last_asked=0.0), renew, running=lambda: len(asked) < 6, clock=lambda: now, sleep=sleep)
    )

    assert (kept, [round(at, 9) for at, _ in asked]) == (True, [1.0, 2.0, 3.0, 4.0, 5.0, 6.0])
    assert all(0.9 * TICK < round(may_wait, 9) == 1.5 for _, may_wait in asked)
