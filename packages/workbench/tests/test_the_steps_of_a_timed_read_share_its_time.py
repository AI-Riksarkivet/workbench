"""A timed read's steps (`workbench.lancekit.timed_reads`) have one time between them: what its tables' opens took is not
given again to what it reads of them."""

from __future__ import annotations

import threading

import pytest

from workbench.exceptions import ServiceUnavailableError
from workbench.lancekit import timed_reads
from workbench.lancekit.timed_reads import TimedReads


def test_a_step_after_one_that_took_the_reads_time_is_given_up_at_once(monkeypatch: pytest.MonkeyPatch) -> None:
    clock, answers = iter([0.0, timed_reads.READ_SECONDS, 100.0, 100.0]), threading.Event()
    reads = TimedReads(1)
    read = reads.of("this search")
    monkeypatch.setattr(timed_reads.time, "monotonic", lambda: next(clock))

    assert read.within(lambda: "opened") == "opened"
    with pytest.raises(ServiceUnavailableError, match="this search took longer than 16 s and was given up"):
        read.within(lambda: answers.wait(2))  # Shorter than the time a step alone would have.
    answers.set()
