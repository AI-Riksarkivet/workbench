"""One HTTP request held to a deadline for the whole of it, not per read.

httpx's timeouts bound each phase (connect, each read, each write) on its own, so a peer that trickles its status line,
its headers or its body a byte at a time never trips them. :func:`request_within` enforces the deadline from outside the
read, by a timer that shuts the request's connection down (:class:`Watchdog`): for httpx's sync client a read blocked in
a socket wakes only when its socket is shut, and that holds whatever phase it is in, where a deadline enforced inside the
transport's read path would need a network backend of its own installed in every client.
"""

from __future__ import annotations

import contextlib
import socket
import threading
import time
from typing import Any, Final

import httpx


#: The part of the deadline each phase of the request (the connect, each read) may take on its own.
_PER_READ: Final = 0.25


class Watchdog:
    """Shuts down every connection a read opened once its deadline passes, from outside the read.

    A timeout per socket operation cannot bound a peer that sends one header line, one TLS record or one body byte at a
    time, each inside it; so the deadline is enforced by this timer rather than by anything the peer does. Each
    connection is reported by httpcore's ``trace`` extension as soon as its TCP connect completes, before any TLS or
    HTTP byte is exchanged; the watchdog keeps a duplicate of its socket (`socket.dup`: the same connection, a file
    descriptor of its own, so it stays usable after TLS takes the original socket object over) and, at the deadline,
    shuts the connection down (``SHUT_RDWR``), which wakes a read blocked in the TLS handshake, the status line, the
    headers or the body with an error in the reading thread. A connection that completes after the deadline is shut
    down at once. The connect itself is bounded by its timeout (at most what is left of the deadline, per address the
    name resolves to); a name lookup is bounded by nothing here (`ABANDONED_READS`).
    """

    def __init__(self, deadline: float) -> None:
        self._lock = threading.Lock()
        self._sockets: list[socket.socket] = []
        self.cut = False
        self._timer = threading.Timer(max(0.0, deadline - time.monotonic()), self._cut)
        self._timer.daemon = True

    def __enter__(self) -> Watchdog:
        self._timer.start()
        return self

    def __exit__(self, *_: object) -> None:
        self._timer.cancel()
        with self._lock:
            for sock in self._sockets:
                sock.close()
            self._sockets.clear()

    def trace(self, event: str, info: dict[str, Any]) -> None:
        """httpcore's trace callback: keeps each connection the moment it is made."""
        if not event.endswith(".connect_tcp.complete"):
            return
        raw = info["return_value"].get_extra_info("socket")
        if not isinstance(raw, socket.socket):
            return
        held = raw.dup()
        with self._lock:
            self._sockets.append(held)
            if self.cut:
                self._shut(held)

    def _cut(self) -> None:
        with self._lock:
            self.cut = True
            for sock in self._sockets:
                self._shut(sock)

    @staticmethod
    def _shut(sock: socket.socket) -> None:
        # A connection already closed by its reader has nothing left to wake.
        with contextlib.suppress(OSError):
            sock.shutdown(socket.SHUT_RDWR)


def request_within(client: httpx.Client, method: str, url: str, *, seconds: float, **kwargs: Any) -> httpx.Response:  # noqa: ANN401 - httpx's own request keywords
    """``client``'s ``method`` request to ``url``, its answer read whole, all within about ``seconds``.

    Raises:
        httpx.TimeoutException: The answer had not been read whole by the deadline.
        httpx.HTTPError: The request failed otherwise.
    """
    deadline = time.monotonic() + seconds
    with Watchdog(deadline) as watchdog:
        try:
            with client.stream(method, url, timeout=httpx.Timeout(seconds * _PER_READ), extensions={"trace": watchdog.trace}, **kwargs) as answer:
                body = bytearray()
                for chunk in answer.iter_bytes():
                    body += chunk
                    if time.monotonic() > deadline:
                        raise httpx.ReadTimeout(f"the answer from {url} was not read whole within {seconds:.0f} s", request=answer.request)
                if watchdog.cut:
                    raise httpx.ReadTimeout(f"the answer from {url} was not read whole within {seconds:.0f} s", request=answer.request)
                headers = [
                    (name, value)
                    for name, value in answer.headers.multi_items()
                    if name.lower() not in ("content-encoding", "content-length", "transfer-encoding")
                ]
                return httpx.Response(answer.status_code, headers=headers, content=bytes(body), request=answer.request)
        except httpx.TransportError as exc:
            if watchdog.cut and not isinstance(exc, httpx.ReadTimeout):
                raise httpx.ReadTimeout(f"the answer from {url} was not read whole within {seconds:.0f} s") from exc
            raise
