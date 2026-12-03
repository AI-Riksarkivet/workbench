"""A peer that trickles its answer is cut at the request's deadline, which httpx's per-read timeouts never reach.

Driven at a real socket: a server that sends its headers or its body a byte every 0.1 s, each read well inside httpx's
read timeout, for 4 s. The request is cut at its 1 s deadline when it returns before the server has sent the byte it sends
at twice the deadline: the server's own sends are the order the cut is judged by, so a cut at 3.9 s fails as surely as
one that waited for the last byte.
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
def trickling(request: pytest.FixtureRequest) -> Iterator[tuple[str, threading.Event]]:
    """A server that trickles the part of its answer the test names: ``headers`` or ``body``, a byte every 0.1 s for 4 s;
    and the event it sets once it has sent the byte of twice the 1 s deadline (the 20th)."""
    past_twice_the_deadline = threading.Event()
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
                for sent in range(1, 41):
                    conn.sendall(head)
                    if sent == 20:
                        past_twice_the_deadline.set()
                    time.sleep(0.1)
                conn.sendall(tail)
            except OSError:
                return

    threading.Thread(target=serve, daemon=True).start()
    yield f"http://127.0.0.1:{listener.getsockname()[1]}/", past_twice_the_deadline
    listener.close()


@pytest.mark.parametrize("trickling", [pytest.param("headers", id="headers"), pytest.param("body", id="body")], indirect=True)
def test_an_answer_trickled_past_the_deadline_is_cut_at_it(trickling: tuple[str, threading.Event]) -> None:
    url, past_twice_the_deadline = trickling

    with httpx.Client() as client, pytest.raises(httpx.ReadTimeout, match="not read whole within 1 s"):
        request_within(client, "GET", url, seconds=1.0)

    assert not past_twice_the_deadline.is_set(), "the request was cut only after the peer sent the byte of twice its deadline"
