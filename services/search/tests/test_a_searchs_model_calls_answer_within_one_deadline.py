"""One search's calls to the model servers answer within one deadline, together.

Real embedding and reranking clients against a loopback server that answers each call after `ANSWERS_AFTER`: with a
deadline of `DEADLINE`, the embedding answers, and the rerank, given only what is left, times out (an `httpx.HTTPError`,
which search answers 503) by the deadline, where each call alone would have been given its own timeout and the search
would have waited for both.
"""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest

from search.services.encoders.base import Deadline
from search.services.encoders.embedding import VLLMEmbeddingClient
from search.services.encoders.reranker import VLLMReranker


ANSWERS_AFTER = 0.6
DEADLINE = 1.0


class _Slow(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:
        del format, args

    def do_POST(self) -> None:
        self.rfile.read(int(self.headers["Content-Length"]))
        time.sleep(ANSWERS_AFTER)
        if self.path == "/v1/embeddings":
            body = {"data": [{"embedding": [1.0, 0.0], "index": 0}]}
        else:
            body = {"results": [{"index": 0, "relevance_score": 0.5}]}
        answer = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(answer)))
        self.end_headers()
        self.wfile.write(answer)


@pytest.fixture
def model_server() -> Iterator[str]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Slow)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()
        server.server_close()


def test_the_rerank_is_given_only_what_the_embedding_left(model_server: str) -> None:
    embedder = VLLMEmbeddingClient(model_server)
    reranker = VLLMReranker(model_server)
    deadline = Deadline(DEADLINE)
    began = time.monotonic()
    try:
        embedded = embedder.embed_text(["a query"], dim=2, deadline=deadline)
        with pytest.raises(httpx.HTTPError):
            reranker.rerank("a query", ["a candidate"], deadline=deadline)
    finally:
        embedder.close()
        reranker.close()

    assert embedded.shape == (1, 2)
    assert time.monotonic() - began < DEADLINE + 0.2
