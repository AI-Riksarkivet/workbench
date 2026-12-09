"""Search's semantic path against the development estate's model stand-in, both real.

The demo seeder's page corpus (`scripts/seed_demo_corpus.py`, its query vectors written by
`workbench.stand_in_vectors`) in a directory catalog, read by the search app, whose model servers are the stand-in
(`python -m annotator.model_endpoint.stand_in`) served in a process of its own: a semantic search whose text repeats a
page's finds that page first, and its rerank orders the hits by the share of the query's words each holds. Exact text
only, as the stand-in says: no meaning is measured here.
"""

from __future__ import annotations

import os
import re
import socket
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
from tests.media_catalog import lake, lakehouse_dir
from workbench.media.lifespan import make_media_state


ROOT = Path(__file__).resolve().parents[3]
PAGE = DOCUMENTS[0]["pages"][1]


@pytest.fixture
def stand_in() -> Iterator[str]:
    """The model stand-in, served on a loopback port by its own entry point, as the dev estate runs it."""
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    process = subprocess.Popen(  # noqa: S603 - argv is the interpreter and a module of this repository
        [sys.executable, "-m", "annotator.model_endpoint.stand_in"],
        cwd=ROOT,
        env={**os.environ, "MODEL_STAND_IN_HOST": "127.0.0.1", "MODEL_STAND_IN_PORT": str(port)},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    address = f"http://127.0.0.1:{port}"
    try:
        deadline = time.monotonic() + 30
        while True:
            try:
                httpx.get(f"{address}/v1/models", timeout=1)
                break
            except httpx.TransportError:
                assert time.monotonic() < deadline, "the stand-in did not answer within 30 s"
                time.sleep(0.1)
        yield address
    finally:
        process.terminate()
        process.wait(timeout=10)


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
