"""What several of the viewer's suites start from."""

from __future__ import annotations

from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from tests.harbour import GRAPH, write_harbour
from tests.media_catalog import lakehouse_dir
from viewer.core.config import ViewerSettings
from viewer.main import create_viewer_app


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
