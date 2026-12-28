"""Storage that holds what it is asked: every open and scan of a Lance table waits, or the scans alone, or one table's
scans, as they do on a store that stopped answering."""

from __future__ import annotations

import threading
from collections.abc import Generator
from contextlib import contextmanager
from typing import Any

import lance
import pytest

from workbench.lancekit import timed_reads


@contextmanager
def stalled(monkeypatch: pytest.MonkeyPatch, *, opens: bool = False, table: str = "", seconds: float = 0.2) -> Generator[None]:
    """Until it is left, a scan of ``table`` (else of any) begun waits, an open of one too where ``opens``, and a timed read
    is waited for ``seconds``."""
    answers, scanner, opened = threading.Event(), lance.LanceDataset.scanner, lance.dataset

    def held(self: lance.LanceDataset, *asked: Any, **options: Any) -> Any:
        assert table not in self.uri or answers.wait(30)
        return scanner(self, *asked, **options)

    def held_open(*asked: Any, **options: Any) -> lance.LanceDataset:
        assert answers.wait(30)
        return opened(*asked, **options)

    with monkeypatch.context() as patched:
        patched.setattr(lance.LanceDataset, "scanner", held)
        if opens:
            patched.setattr(lance, "dataset", held_open)
        patched.setattr(timed_reads, "READ_SECONDS", seconds)
        try:
            yield
        finally:
            answers.set()
