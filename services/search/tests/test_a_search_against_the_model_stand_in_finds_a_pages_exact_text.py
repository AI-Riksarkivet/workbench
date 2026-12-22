"""A semantic search and its rerank, against the model stand-in served in a process of its own.

The stand-in matches words and knows no meaning, so only a page's exact text is searched for.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
import time
from collections.abc import Iterator
from pathlib import Path

import httpx
import lance_namespace
import lancedb
import pytest
from fastapi.testclient import TestClient

from scripts.seed_demo_corpus import DOCUMENTS, seed
from search.core.config import SearchSettings
from search.main import create_search_app
from tests.arrow_answer import read_table
from tests.loopback import free_port, listens
from tests.media_catalog import lake, lakehouse_dir
from workbench.media.lifespan import make_media_state


ROOT = Path(__file__).resolve().parents[3]
PAGE = DOCUMENTS[0]["pages"][1]


@pytest.fixture
def stand_in(tmp_path: Path) -> Iterator[str]:
    """The model stand-in, on a loopback port.

    It is given its port as a number, which another process may take before it does. It is then started again on another
    port, at most three times in all.
    """
    failures: list[str] = []
    for attempt in range(3):
        port = free_port()
        log = tmp_path / f"stand-in-{attempt}.log"
        process = subprocess.Popen(  # noqa: S603 - argv is the interpreter and a module of this repository
            [sys.executable, "-m", "annotator.model_endpoint.stand_in"],
            cwd=ROOT,
            env={**os.environ, "MODEL_STAND_IN_HOST": "127.0.0.1", "MODEL_STAND_IN_PORT": str(port)},
            stdout=subprocess.DEVNULL,
            stderr=log.open("wb"),
        )
        address = f"http://127.0.0.1:{port}"
        try:
            deadline = time.monotonic() + 30
            while process.poll() is None and time.monotonic() < deadline:
                try:
                    # Any answer says that a server is there, and `listens` that it is this one.
                    httpx.get(f"{address}/v1/models", timeout=1)
                    if listens(process.pid, port):
                        yield address
                        return
                except httpx.TransportError:
                    pass
                time.sleep(0.1)
        finally:
            if process.poll() is None:
                process.terminate()
            process.wait(timeout=10)
        failures.append(log.read_text(errors="replace")[-2000:] or f"no answer at {address} within 30 s")
    raise RuntimeError(f"the stand-in did not start: {failures}")


def _words(text: str) -> set[str]:
    return set(re.findall(r"\w+", text.lower()))


def test_a_pages_exact_text_finds_it_and_the_rerank_orders_by_word_overlap(tmp_path: Path, stand_in: str) -> None:
    properties = {"root": str(tmp_path / "catalog")}
    pages = lake(seed(lance_namespace.connect("dir", properties), lancedb.connect_namespace("dir", properties), "demo")[0])
    settings = SearchSettings.model_validate({**lakehouse_dir(properties["root"]), "WORKBENCH_EMBED_URL": stand_in, "WORKBENCH_RERANK_URL": stand_in})

    with TestClient(create_search_app(make_media_state(settings), settings)) as client:
        found = client.get("/api/search", params={"dataset": pages, "q": PAGE, "mode": "semantic", "n": 5})
        reranked = client.get("/api/search", params={"dataset": pages, "q": PAGE, "mode": "semantic", "n": 5, "rerank": "true"})

    assert (found.status_code, reranked.status_code) == (200, 200), (found.text, reranked.text)
    assert read_table(found).column("text").to_pylist()[0] == PAGE
    overlaps = [len(_words(PAGE) & _words(text)) / len(_words(PAGE)) for text in read_table(reranked).column("text").to_pylist()]
    assert overlaps[0] == 1.0
    assert overlaps == sorted(overlaps, reverse=True), overlaps
