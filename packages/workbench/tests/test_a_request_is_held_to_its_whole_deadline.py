"""A peer that trickles its answer is cut at the request's deadline, which httpx's per-read timeouts never reach.

Driven at a real socket: a server that sends its headers or its body a byte every 0.1 s, each read well inside httpx's
read timeout.
"""

from __future__ import annotations

import socket
import threading
import time
from collections.abc import Iterator

import httpx
import pytest

from workbench.deadline import request_within


@pytest.fixture
def trickling(request: pytest.FixtureRequest) -> Iterator[str]:
    """A server that trickles the part of its answer the test names: ``headers`` or ``body``, for 4 s."""
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen()

    def serve() -> None:
        conn, _ = listener.accept()
        with conn:
            conn.recv(65536)
            if request.param == "headers":
                conn.sendall(b"HTTP/1.1 200 OK\r\n")
                head, tail = b"X", b": y\r\ncontent-length: 0\r\n\r\n"
            else:
                conn.sendall(b"HTTP/1.1 200 OK\r\ncontent-length: 40\r\n\r\n")
                head, tail = b"x", b""
            try:
                for _ in range(40):
                    conn.sendall(head)
                    time.sleep(0.1)
                conn.sendall(tail)
            except OSError:
                return

    threading.Thread(target=serve, daemon=True).start()
    yield f"http://127.0.0.1:{listener.getsockname()[1]}/"
    listener.close()


@pytest.mark.parametrize("trickling", [pytest.param("headers", id="headers"), pytest.param("body", id="body")], indirect=True)
def test_an_answer_trickled_past_the_deadline_is_cut_at_it(trickling: str) -> None:
    started = time.monotonic()

    with httpx.Client() as client, pytest.raises(httpx.ReadTimeout, match="not read whole within 1 s"):
        request_within(client, "GET", trickling, seconds=1.0)

    assert time.monotonic() - started < 1.5, "the request outlasted its deadline by more than one read"
