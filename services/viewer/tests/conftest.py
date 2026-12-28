"""What several of the viewer's suites start from."""

from __future__ import annotations

import threading
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from tests.harbour import GRAPH, write_harbour
from tests.media_catalog import lakehouse_dir
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app
from workbench.build_slots import BuildsBusy, BuildSlot, BuildSlots
from workbench.lancekit import scans


@pytest.fixture
def harbour(tmp_path: Path) -> Iterator[Callable[..., TestClient]]:
    """The viewer on the harbour's tables, written as asked (:func:`tests.harbour.write_harbour`)."""
    opened: list[TestClient] = []

    def client(graph: dict[str, Any] | None = GRAPH, **written: Any) -> TestClient:
        write_harbour(tmp_path, graph, **written)
        opened.append(TestClient(create_viewer_app(ViewerSettings.model_validate(lakehouse_dir(tmp_path)))).__enter__())
        return opened[-1]

    yield client
    for one in opened:
        one.__exit__(None, None, None)


@pytest.fixture
def after_a_scan(monkeypatch: pytest.MonkeyPatch) -> Callable[..., list[Any]]:
    """What each of ``asks`` answers when it first finds the pod's one scan slot taken by another read of the page, which
    gives it back once one of them has met it taken."""

    def answered(viewer: TestClient, *asks: Callable[[], Any]) -> list[Any]:
        slots, refused = BuildSlots("sort or filter", scans.SCAN_SLOTS), threading.Event()
        acquire = slots.acquire

        def told() -> BuildSlot:
            try:
                return acquire()
            except BuildsBusy:
                refused.set()
                raise

        monkeypatch.setattr(slots, "acquire", told)
        viewer.app.state.resources.sort_slots = slots
        with ThreadPoolExecutor(len(asks)) as pool:
            with acquire():
                asked = [pool.submit(ask) for ask in asks]
                assert refused.wait(30)
            return [each.result() for each in asked]

    return answered
