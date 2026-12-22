"""The decodes the serving process runs, a bounded number at once, each in a process of its own (`derive.decode`).

``RLIMIT_AS`` covers a whole process, so only in one of its own can a decode that needs too much memory fail alone. The
same holds for media that crashes a decoder.
"""

from __future__ import annotations

import asyncio
import logging
import os
from collections.abc import Awaitable, Callable
from http import HTTPStatus
from typing import Final

from pydantic import ValidationError

from derive.config import DeriveSettings
from derive.decode import DecodeJob, DecodeOutcome
from workbench.build_slots import BuildSlots
from workbench.child_process import ended, read_bounded, read_tail, spawn
from workbench.derived_media import ANSWER_JSON_BYTES, Peaks, Spectrogram, SpectrogramTile
from workbench.exceptions import DomainError, ForbiddenError, NotFoundError, ServiceUnavailableError


#: A decode stops itself after 120 s and answers what it has read (``DEADLINE_SECONDS`` of `derive.peaks` and of
#: `derive.spectrogram`, not imported here because those modules load FFmpeg). The rest is for its start and a last read.
KILL_AFTER_SECONDS: Final = 150.0
#: How often a running decode asks whether its caller is still there.
POLL_SECONDS: Final = 0.5
#: Room for the outcome's own keys, beside the answer it carries.
_OUTCOME_BYTES: Final = 1024
#: Keeps the address space a decode maps close to the memory it uses. On 20 cores an hour of 48 kHz stereo Opus mapped
#: 1,028 MiB with the defaults and 267 MiB with these, and held 110 MiB either way (2026-12-08).
DECODE_ENVIRONMENT: Final = {"OPENBLAS_NUM_THREADS": "1", "MALLOC_ARENA_MAX": "2"}
log = logging.getLogger(__name__)


class UnreadableMedia(DomainError):
    """The cell's bytes are no media FFmpeg decodes, or need more memory than one decode may map."""

    status_code = HTTPStatus.UNPROCESSABLE_ENTITY
    title = "Unprocessable Content"
    problem_type = "about:blank#unreadable-media"


class CallerLeft(Exception):
    """The caller went away, and its decode was killed."""


def _log_failed(returncode: int, stderr: bytes) -> None:
    """Log a decode that ended without an answer, with the end of what it wrote to stderr."""
    log.warning("decode_failed", extra={"ended": ended(returncode), "stderr": stderr.decode("utf-8", "replace")})


class Decodes:
    """Runs each decode in a child process, at most ``settings.decodes`` at once."""

    def __init__(self, settings: DeriveSettings) -> None:
        self._settings = settings
        self._slots = BuildSlots("decode", settings.decodes)

    async def peaks(self, link: str, gone: Callable[[], Awaitable[bool]]) -> Peaks:
        """The waveform of the cell ``link`` names; :meth:`made` says what it raises."""
        outcome = await self.made(DecodeJob(url=self._url(link)), gone)
        if outcome.peaks is None:
            raise UnreadableMedia("the decode answered no waveform")
        return outcome.peaks

    async def spectrogram(self, link: str, gone: Callable[[], Awaitable[bool]]) -> Spectrogram:
        """The coarse levels of the spectrogram of the cell ``link`` names; :meth:`made` says what it raises."""
        outcome = await self.made(DecodeJob(url=self._url(link), make="spectrogram"), gone)
        if outcome.spectrogram is None:
            raise UnreadableMedia("the decode answered no spectrogram")
        return outcome.spectrogram

    async def tile(self, link: str, level: int, tile: int, gone: Callable[[], Awaitable[bool]]) -> SpectrogramTile:
        """One tile of a level of the spectrogram of the cell ``link`` names; :meth:`made` says what it raises."""
        outcome = await self.made(DecodeJob(url=self._url(link), make="tile", level=level, tile=tile), gone)
        if outcome.tile is None or (outcome.tile.level, outcome.tile.tile) != (level, tile):
            raise UnreadableMedia("the decode answered no such tile")
        return outcome.tile

    def _url(self, link: str) -> str:
        return f"{str(self._settings.media_url).rstrip('/')}/{link}"

    async def made(self, job: DecodeJob, gone: Callable[[], Awaitable[bool]]) -> DecodeOutcome:
        """What ``job`` makes of its cell.

        Raises:
            BuildsBusy: Every decode slot is taken (503 with Retry-After).
            CallerLeft: ``gone`` answered true, and the decode was killed.
            ForbiddenError: The media door refused the link.
            NotFoundError: The media door holds no bytes for the link.
            UnreadableMedia: The bytes are no media FFmpeg decodes, or need more memory than a decode may map, or the decode
                ended without an answer.
            ServiceUnavailableError: The decode did not end in time, or the media door could not be read.
        """
        with self._slots.acquire():
            outcome = await self._run(job, gone)
        return self._answer(outcome)

    async def _run(self, job: DecodeJob, gone: Callable[[], Awaitable[bool]]) -> DecodeOutcome:
        child = spawn("derive.decode", [str(self._settings.decode_memory_bytes)], env={**os.environ, **DECODE_ENVIRONMENT})
        if child.stdin is None or child.stdout is None or child.stderr is None:
            raise TypeError("a decode's process is started with its three pipes")
        limit = ANSWER_JSON_BYTES[job.make] + _OUTCOME_BYTES
        answer = asyncio.ensure_future(asyncio.to_thread(read_bounded, child.stdout, limit))
        errors = asyncio.ensure_future(asyncio.to_thread(read_tail, child.stderr))
        loop = asyncio.get_running_loop()
        deadline = loop.time() + KILL_AFTER_SECONDS
        try:
            # A job is far smaller than a pipe's buffer, so this write never waits for the child.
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
            raise UnreadableMedia(f"the decode of this media ended without an answer, {ended(child.returncode)}") from exc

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
