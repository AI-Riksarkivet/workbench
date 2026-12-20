"""A gate in front of the viewer's signed media door, for `derive`'s suites: it passes every range `derive` reads on to
the door, counts them, and while closed holds them, so a test knows when a build is reading and can keep it reading.

`derive` is pointed at it (``DERIVE_MEDIA_URL``) instead of the viewer's own door; the reads it passes on are the
door's answers, byte for byte. Nothing is stood in for: the viewer, its door and `derive` all run.
"""

from __future__ import annotations

import threading

import httpx
from fastapi import FastAPI, Request, Response
from starlette.concurrency import run_in_threadpool


class MediaDoorGate:
    """The gate: :attr:`app` serves it; :attr:`target` is the door it passes reads on to, set once the viewer listens."""

    def __init__(self) -> None:
        self.target = ""
        self.reads = 0
        #: Set by the first read the gate sees.
        self.reading = threading.Event()
        self._open = threading.Event()
        self._open.set()
        self.app = FastAPI(title="media door gate")
        self.app.get("/{token}")(self._pass)

    def close(self) -> None:
        """Hold every read from now until :meth:`open`."""
        self._open.clear()

    def open(self) -> None:
        self._open.set()

    async def _pass(self, token: str, request: Request) -> Response:
        self.reads += 1
        self.reading.set()
        await run_in_threadpool(self._open.wait, 60)
        headers = {name: value for name, value in request.headers.items() if name.lower() == "range"}
        async with httpx.AsyncClient(timeout=30) as client:
            answer = await client.get(f"{self.target}/{token}", headers=headers)
        kept = {name: value for name, value in answer.headers.items() if name.lower() in {"content-range", "content-type", "accept-ranges"}}
        return Response(answer.content, status_code=answer.status_code, headers=kept)


__all__ = ["MediaDoorGate"]
