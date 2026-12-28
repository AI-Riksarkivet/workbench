"""Loopback servers for the suites, on ports no other test can take from them.

A port found by binding port 0 and closing the probe is free only until the probe closes: under xdist another worker's
server, or any process's outgoing connection, may take it before the server binds it again (seen 2026-12-20 in
`dagger call test`: "viewer did not start on 43423", errno 98). So a server that can be given a socket is given one
already listening (:func:`listening`), held from its bind to the end of the block, and the port is never released while
the test needs it: in this process under uvicorn (:func:`served`), or inherited by a uvicorn process of its own
(``--fd=<n>`` with the descriptor in ``pass_fds``; uvicorn serves on the socket it is handed).

A binary that takes only a port number (PostgreSQL, OpenFGA, OpenBao, RustFS; given port 0, OpenBao 2.7.4 does
not name the port it bound, nor OpenFGA 1.23.1 its HTTP one, measured 2026-12-28 and 2026-12-26) is started on :func:`free_port`'s port and counted as
started only once it is known to be the listener: :func:`listens` finds that very process listening on it (PostgreSQL,
OpenFGA), or it answers as itself (OpenBao to its own root token, RustFS to its own root keys), so an answer from another
worker's server that took the port first is never mistaken for its own; a process that found the port taken ends, and
its caller starts it again on another port, a bounded number of times.
"""

from __future__ import annotations

import os
import socket
import threading
import time
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path

import uvicorn
from fastapi import FastAPI


@contextmanager
def listening() -> Generator[socket.socket]:
    """A TCP socket bound to a free loopback port and listening, closed when the block ends."""
    with socket.create_server(("127.0.0.1", 0)) as sock:
        yield sock


def url_of(sock: socket.socket) -> str:
    """The ``http://`` address a listening loopback socket answers on."""
    return f"http://127.0.0.1:{sock.getsockname()[1]}"


@contextmanager
def served(app: FastAPI, sock: socket.socket) -> Generator[str]:
    """``app`` under uvicorn on the listening ``sock`` (:func:`listening`), its lifespan run, until the block ends: its
    address."""
    server = uvicorn.Server(uvicorn.Config(app, log_level="warning"))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    thread.start()
    deadline = time.monotonic() + 15
    while not server.started:
        if not thread.is_alive() or time.monotonic() > deadline:
            raise RuntimeError(f"{app.title} did not start on {url_of(sock)}")
        time.sleep(0.01)
    try:
        yield url_of(sock)
    finally:
        server.should_exit = True
        thread.join(timeout=15)


@contextmanager
def refusing() -> Generator[int]:
    """A loopback port bound and not listening until the block ends: a connection to it is refused, and no other process
    can take it meanwhile."""
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        yield int(sock.getsockname()[1])


def free_port() -> int:
    """A loopback port free now, for a binary that takes only a number: free until another process binds it, so the
    server started on it is checked with :func:`listens` and started again on another when it is not the listener."""
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def listens(pid: int, port: int) -> bool:
    """Whether the process ``pid`` itself holds a socket listening on TCP ``port``, IPv4 or IPv6 (Linux's ``/proc``): its
    descriptors' socket inodes against the listening sockets of its network namespace."""
    inodes: set[str] = set()
    try:
        for fd in Path(f"/proc/{pid}/fd").iterdir():
            try:
                target = os.readlink(fd)
            except OSError:
                continue
            if target.startswith("socket:["):
                inodes.add(target.removeprefix("socket:[").removesuffix("]"))
        tables = [Path(f"/proc/{pid}/net/{name}").read_text(encoding="ascii") for name in ("tcp", "tcp6")]
    except OSError:
        return False
    for line in (row for table in tables for row in table.splitlines()[1:]):
        fields = line.split()
        local, state, inode = fields[1], fields[3], fields[9]
        # State 0A is TCP_LISTEN; the local address is hex `<address>:<port>`.
        if state == "0A" and int(local.rsplit(":", 1)[1], 16) == port and inode in inodes:
            return True
    return False
