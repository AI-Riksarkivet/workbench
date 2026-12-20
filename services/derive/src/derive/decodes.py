"""The decodes the serving process runs: each in a process of its own (`derive.decode`), a bounded number at once.

A decode is a child process, never a thread of this one, for one reason: its memory limit. ``RLIMIT_AS`` is a process's,
so a decode that needs more than :attr:`DeriveSettings.decode_memory_bytes` fails itself (`derive.decode`) and this
process answers that one request with the reason, while it and every other decode go on. A child that ends without an
answer (a decoder crashing on hostile media, a signal) is that request's failure too, named by how it ended.

A decode past :attr:`DeriveSettings.decodes` at once is refused with 503 and Retry-After (`workbench.build_slots`), a
caller that leaves ends its decode (the child is killed), and a decode past its deadline is killed.
"""

from __future__ import annotations

import asyncio
import logging
import os
import signal
import subprocess
import sys
from collections.abc import Awaitable, Callable
from http import HTTPStatus
from typing import IO, Final

from pydantic import ValidationError

from derive.config import DeriveSettings
from derive.decode import DecodeJob, DecodeOutcome
from workbench.build_slots import BuildSlots
from workbench.derived_media import ANSWER_JSON_BYTES, Peaks, Spectrogram, SpectrogramTile
from workbench.exceptions import DomainError, ForbiddenError, NotFoundError, ServiceUnavailableError


#: How long a decode's process is given before it is killed: the decode's own deadline (`derive.peaks.DEADLINE_SECONDS`
#: and `derive.spectrogram.DEADLINE_SECONDS`, 120 s each, at which it stops and answers what it read) and 30 s for its
#: start and a last range read. Not imported from there: those modules load FFmpeg, which only a decode's own process
#: does.
KILL_AFTER_SECONDS: Final = 150.0
#: How often a running decode asks whether its caller is still there.
POLL_SECONDS: Final = 0.5
#: What a decode's outcome holds beside what it made: the outcome's own keys.
_OUTCOME_BYTES: Final = 1024
#: What a decode's process runs with beside the service's own environment: what keeps its address space close to what it
#: uses, so its limit bounds memory rather than reservations. Measured 2026-12-08 decoding an hour of 48 kHz stereo Opus
#: (40 MB, 359,252 buckets): with the defaults on a 20-core host it mapped 1,028 MiB (OpenBLAS's per-core buffers, which
#: no reduction here uses, and glibc's per-thread arenas) and held 110 MiB resident, and an address-space limit of 1 GiB
#: failed it; with one OpenBLAS thread and two arenas it mapped 267 MiB at its peak, the same 110 MiB resident, and
#: decoded whole under a limit of 320 MiB (256 MiB failed it, as a `MemoryError` naming the array it could not hold).
DECODE_ENVIRONMENT: Final = {"OPENBLAS_NUM_THREADS": "1", "MALLOC_ARENA_MAX": "2"}
log = logging.getLogger(__name__)

#: How much of a decode's stderr is kept for the log of a decode that ended without an answer: FFmpeg's own warnings
#: and a crash's traceback.
_STDERR_BYTES: Final = 8 * 1024


class UnreadableMedia(DomainError):
    """The cell's bytes are no media FFmpeg decodes, or decoding them needs more than one decode may hold."""

    status_code = HTTPStatus.UNPROCESSABLE_ENTITY
    title = "Unprocessable Content"
    problem_type = "about:blank#unreadable-media"


class CallerLeft(Exception):
    """The caller went away; its decode was ended."""


def _bounded(stream: IO[bytes], limit: int) -> bytes | None:
    """All of ``stream`` up to its end, or ``None`` once it passes ``limit`` bytes; read on a worker thread."""
    held = bytearray()
    while chunk := stream.read(64 * 1024):
        held += chunk
        if len(held) > limit:
            return None
    return bytes(held)


def _tail(stream: IO[bytes]) -> bytes:
    """``stream`` drained to its end, its last bytes kept; read on a worker thread."""
    kept = b""
    while chunk := stream.read(64 * 1024):
        kept = (kept + chunk)[-_STDERR_BYTES:]
    return kept


def _spawn(address_bytes: int) -> subprocess.Popen[bytes]:
    """A decode's process, started by posix_spawn.

    NOT BY THE EVENT LOOP. uvicorn runs on uvloop where it is installed (the image's), and uvloop starts a subprocess
    with libuv, which forks the serving process and runs every at-fork hook a library registered (``after_in_child``) in
    that copy of a multi-threaded process before the exec: measured 2026-12-09, a hook ran in the child of every decode
    started through ``asyncio.create_subprocess_exec`` under uvloop (`tests/derive_service.py`'s marker). CPython's
    ``subprocess`` takes posix_spawn, which runs no hook, whatever loop runs this, when nothing asks it for a fork:
    `close_fds` off (this build has no posix_spawn close-from, ``subprocess._HAVE_POSIX_SPAWN_CLOSEFROM`` False with
    glibc 2.39), no ``cwd``, no ``preexec_fn``. Off is safe here: every descriptor Python opens is close-on-exec
    (PEP 446), and the child is given only its three pipes.
    """
    return subprocess.Popen(  # noqa: S603 - this interpreter, this package's own module, and a number
        [sys.executable, "-m", "derive.decode", str(address_bytes)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env={**os.environ, **DECODE_ENVIRONMENT},
        close_fds=False,
    )


def _log_failed(returncode: int, stderr: bytes) -> None:
    """A decode that ended without an answer, logged with the last of what FFmpeg and Python wrote to its stderr."""
    log.warning("decode_failed", extra={"ended": _ended(returncode), "stderr": stderr.decode("utf-8", "replace")})


def _ended(returncode: int) -> str:
    if returncode < 0:
        return f"on signal {signal.Signals(-returncode).name}"
    return f"with exit status {returncode}"


class Decodes:
    """Runs one decode per request in a child process, at most ``settings.decodes`` at once."""

    def __init__(self, settings: DeriveSettings) -> None:
        self._settings = settings
        self._slots = BuildSlots("decode", settings.decodes)

    async def peaks(self, link: str, gone: Callable[[], Awaitable[bool]]) -> Peaks:
        """The waveform of the cell ``link`` names (see :meth:`made` for what it raises)."""
        outcome = await self.made(DecodeJob(url=self._url(link)), gone)
        if outcome.peaks is None:
            raise UnreadableMedia("the decode answered no waveform")
        return outcome.peaks

    async def spectrogram(self, link: str, gone: Callable[[], Awaitable[bool]]) -> Spectrogram:
        """The coarse levels of the spectrogram of the cell ``link`` names (see :meth:`made`)."""
        outcome = await self.made(DecodeJob(url=self._url(link), make="spectrogram"), gone)
        if outcome.spectrogram is None:
            raise UnreadableMedia("the decode answered no spectrogram")
        return outcome.spectrogram

    async def tile(self, link: str, level: int, tile: int, gone: Callable[[], Awaitable[bool]]) -> SpectrogramTile:
        """Tile ``tile`` of level ``level`` of the spectrogram of the cell ``link`` names (see :meth:`made`)."""
        outcome = await self.made(DecodeJob(url=self._url(link), make="tile", level=level, tile=tile), gone)
        if outcome.tile is None or (outcome.tile.level, outcome.tile.tile) != (level, tile):
            raise UnreadableMedia("the decode answered no such tile")
        return outcome.tile

    def _url(self, link: str) -> str:
        return f"{str(self._settings.media_url).rstrip('/')}/{link}"

    async def made(self, job: DecodeJob, gone: Callable[[], Awaitable[bool]]) -> DecodeOutcome:
        """What ``job`` makes of its cell.

        Raises:
            BuildsBusy: every decode slot is taken (503, Retry-After).
            CallerLeft: the caller went away; the decode was killed.
            ForbiddenError, NotFoundError: the media door refused the link, as it said.
            UnreadableMedia: the bytes are no media FFmpeg decodes, need more memory than a decode may map, or the
                decode ended without an answer.
            ServiceUnavailableError: the decode did not end in time, or the door could not be read.
        """
        with self._slots.acquire():
            outcome = await self._run(job, gone)
        return self._answer(outcome)

    async def _run(self, job: DecodeJob, gone: Callable[[], Awaitable[bool]]) -> DecodeOutcome:
        child = _spawn(self._settings.decode_memory_bytes)
        if child.stdin is None or child.stdout is None or child.stderr is None:
            raise TypeError("a decode's process is started with its three pipes")
        limit = ANSWER_JSON_BYTES[job.make] + _OUTCOME_BYTES
        answer = asyncio.ensure_future(asyncio.to_thread(_bounded, child.stdout, limit))
        errors = asyncio.ensure_future(asyncio.to_thread(_tail, child.stderr))
        loop = asyncio.get_running_loop()
        deadline = loop.time() + KILL_AFTER_SECONDS
        try:
            # The job is a few hundred bytes, far below a pipe's buffer, so this write does not wait on the child.
            child.stdin.write(job.model_dump_json().encode())
            child.stdin.close()
            while child.poll() is None:
                done, _ = await asyncio.wait({answer}, timeout=POLL_SECONDS)
                if done and answer.result() is None:
                    break
                if await gone():
                    raise CallerLeft
                if loop.time() > deadline:
                    raise ServiceUnavailableError(f"the decode did not end within {KILL_AFTER_SECONDS:.0f} s", headers={"Retry-After": "30"})
        finally:
            if child.poll() is None:
                child.kill()
            await asyncio.to_thread(child.wait)
            body, stderr = await answer, await errors
            for pipe in (child.stdin, child.stdout, child.stderr):
                pipe.close()
        if body is None:
            _log_failed(child.returncode, stderr)
            raise UnreadableMedia(f"the decode answered more than {limit} bytes")
        try:
            return DecodeOutcome.model_validate_json(body)
        except ValidationError as exc:
            _log_failed(child.returncode, stderr)
            raise UnreadableMedia(f"the decode of this media ended without an answer, {_ended(child.returncode)}") from exc

    def _answer(self, outcome: DecodeOutcome) -> DecodeOutcome:
        if outcome.peaks is not None or outcome.spectrogram is not None or outcome.tile is not None:
            return outcome
        if outcome.out_of_memory:
            raise UnreadableMedia(f"decoding this media needs more than the {self._settings.decode_memory_bytes // (1024 * 1024)} MiB one decode may map")
        if outcome.unreadable is not None:
            raise UnreadableMedia(f"this media could not be decoded: {outcome.unreadable}")
        if outcome.refused is not None:
            refused = outcome.refused
            if refused.status == HTTPStatus.NOT_FOUND:
                raise NotFoundError(f"the media door holds no bytes for this link: {refused.detail}")
            if refused.status == HTTPStatus.FORBIDDEN:
                raise ForbiddenError(f"the media door refused this link: {refused.detail}")
            raise ServiceUnavailableError(f"the media door answered {refused.status}: {refused.detail}", headers={"Retry-After": "5"})
        raise UnreadableMedia("the decode answered nothing")


__all__ = ["CallerLeft", "Decodes", "UnreadableMedia"]
