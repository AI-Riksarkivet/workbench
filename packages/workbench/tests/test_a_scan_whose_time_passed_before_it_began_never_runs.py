"""A scan waits for a thread of the calls' own pool (`workbench.lancekit.catalog`): one still waiting there when its time
passes was refused, so it reads nothing once a thread comes free."""

from __future__ import annotations

import threading
from concurrent.futures import ThreadPoolExecutor

import pytest

from workbench.build_slots import BuildSlots
from workbench.exceptions import ServiceUnavailableError
from workbench.lancekit import catalog, scans


def test_a_scan_refused_while_it_waited_for_a_thread_never_runs(monkeypatch: pytest.MonkeyPatch) -> None:
    released, ran = threading.Event(), []
    slots = BuildSlots("sort or filter", 1)
    monkeypatch.setattr(scans, "FILTER_SECONDS", 0.05)
    with ThreadPoolExecutor(1) as calls:
        monkeypatch.setattr(catalog, "_CALLS", calls)
        catalog.begun(lambda: released.wait(30))

        with pytest.raises(ServiceUnavailableError, match=r"sorting took longer than 0\.05 s and was given up; page it"):
            scans.in_scan_slot(slots, None, lambda _: ran.append("read"), doing="sorting", helps="page it")
        released.set()

    assert ran == []
    slots.acquire().release()
