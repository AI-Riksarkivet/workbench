"""A document's waveform, asked of `derive` for one cell, and the answer the viewer keeps and serves (ADR 0043).

THE VIEWER PARSES NO MEDIA. It authorizes the person's read of the document as every door does, signs a short media
link for the one cell (`viewer.services.signed_media`, :data:`workbench.derived_media.DERIVE_LINK_SECONDS`), and asks
`derive` with it on the pod's projected ServiceAccount token for `derive`'s audience. `derive` reads the cell's bytes
back through the viewer's own signed media door, on the link alone, decodes them in a process of its own that holds no
credential, and answers :class:`workbench.derived_media.Peaks` as JSON. The viewer validates that model, bounded, and
keeps the Arrow answer it builds from it in its one answer budget, so a waveform is decoded once per document version.

A build every caller has left stops waiting at once: the call to `derive` is cancelled, which closes its connection, and
`derive` ends the decode it started for it.
"""

from __future__ import annotations

import asyncio
import json
import threading
from http import HTTPStatus
from pathlib import Path
from typing import Final

import anyio.from_thread
import httpx
import pyarrow as pa
from pydantic import HttpUrl, ValidationError

from workbench.arrow_answers import dictionary_encoded
from workbench.derived_media import Peaks, PeaksAsked
from workbench.exceptions import DomainError, ForbiddenError, NotFoundError, ServiceUnavailableError
from workbench.governed.token_exchange import ServiceToken


#: The longest the viewer waits for `derive`: its decode's deadline and its process's start, then `derive`'s own kill
#: (`derive.decodes.KILL_AFTER_SECONDS`, 150 s) with room for the answer.
DERIVE_SECONDS: Final = 160.0
#: How often a waiting build asks whether anyone still wants it.
_POLL_SECONDS: Final = 0.25
#: The most an answer of `derive`'s may be: the levels' base64 at `MAX_BUCKETS` (1.44 MB) and the rest of the model.
MAX_ANSWER_BYTES: Final = 2 * 1024 * 1024


class UnreadableMedia(DomainError):
    """A document's media is not where a waveform can be decoded from, or is in no container FFmpeg reads."""

    status_code = HTTPStatus.UNPROCESSABLE_ENTITY
    title = "Unprocessable Content"
    problem_type = "about:blank#unreadable-media"


class NotAWaveform(DomainError):
    """`derive` answered 200 with something :class:`workbench.derived_media.Peaks` does not admit: nothing of it is
    kept or served, and the person is told which rule it broke."""

    status_code = HTTPStatus.BAD_GATEWAY
    title = "Bad Gateway"
    problem_type = "about:blank#not-a-waveform"


class StoppedWaiting(Exception):
    """Every caller left while `derive` decoded; the call was cancelled."""


def peaks_table(peaks: Peaks) -> pa.Table:
    """``peaks`` as its answer: one row, the levels a ``binary`` column the browser reads as bytes, the stream's sample
    rate and the samples one bucket spans as whole numbers, ``cut`` a closed text column (`docs/design/data-path.md` §5)."""
    table = pa.table(
        {
            "duration": pa.array([peaks.duration], pa.float64()),
            "decoded": pa.array([peaks.decoded], pa.float64()),
            "sample_rate": pa.array([peaks.sample_rate], pa.int32()),
            "samples_per_bucket": pa.array([peaks.samples_per_bucket], pa.int64()),
            "audio": pa.array([peaks.audio], pa.bool_()),
            "floor_db": pa.array([peaks.floor_db], pa.float64()),
            "cut": pa.array([peaks.cut], pa.string()),
            "levels": pa.array([peaks.levels], pa.binary()),
        }
    )
    return dictionary_encoded(table, ["cut"])


def _detail(body: bytes) -> str:
    try:
        problem = json.loads(body)
    except ValueError:
        return ""
    return str(problem.get("detail", ""))[:500] if isinstance(problem, dict) else ""


def _broken(exc: ValidationError) -> str:
    """The first rule the answer broke: the field and the model's own words, never a value `derive` sent."""
    [first, *_] = exc.errors(include_url=False, include_input=False, include_context=False)
    field = ".".join(str(part) for part in first["loc"])
    return f"{field}: {first['msg']}"[:300] if field else str(first["msg"])[:300]


class Derive:
    """`derive`'s waveform door, asked as this pod."""

    def __init__(self, url: HttpUrl, token_file: Path | None) -> None:
        self._url = f"{str(url).rstrip('/')}/api/v1/peaks"
        self._token = ServiceToken(path=token_file) if token_file is not None else None

    def peaks(self, link: str, stop: threading.Event) -> Peaks:
        """The waveform of the cell ``link`` names; called from a build's worker thread, the call made on the event loop.

        Raises:
            StoppedWaiting: ``stop`` was set (every caller left) before `derive` answered.
            UnreadableMedia: `derive` could not decode the media, and says why (422).
            NotFoundError: the cell holds nothing.
            ForbiddenError: the media door refused the link `derive` read with (its reader no longer reads the cell,
                or the link expired while `derive` waited for a decode slot), with the door's reason.
            NotAWaveform: `derive` answered something that is not a waveform, with the rule it broke (502).
            ServiceUnavailableError: `derive` is busy (its Retry-After passed on), unreachable or refused this pod.
        """
        return anyio.from_thread.run(self._peaks, link, stop)

    async def _peaks(self, link: str, stop: threading.Event) -> Peaks:
        call = asyncio.ensure_future(self._ask(link))
        while True:
            done, _ = await asyncio.wait({call}, timeout=_POLL_SECONDS)
            if done:
                return call.result()
            if stop.is_set():
                call.cancel()
                raise StoppedWaiting

    async def _ask(self, link: str) -> Peaks:
        headers = {"Authorization": f"Bearer {self._token.read()}"} if self._token is not None else {}
        body = bytearray()
        try:
            async with (
                httpx.AsyncClient(timeout=httpx.Timeout(DERIVE_SECONDS, connect=5.0), follow_redirects=False) as client,
                client.stream("POST", self._url, json=PeaksAsked(link=link).model_dump(), headers=headers) as answer,
            ):
                async for chunk in answer.aiter_bytes():
                    body += chunk
                    if len(body) > MAX_ANSWER_BYTES:
                        raise ServiceUnavailableError(f"derive answered more than {MAX_ANSWER_BYTES} bytes")
                status, retry_after = answer.status_code, answer.headers.get("retry-after")
        except httpx.HTTPError as exc:
            raise ServiceUnavailableError(f"derive could not be asked: {type(exc).__name__}", headers={"Retry-After": "5"}) from exc
        return _answer(status, bytes(body), retry_after)


def _answer(status: int, body: bytes, retry_after: str | None) -> Peaks:
    if status == HTTPStatus.OK:
        try:
            return Peaks.model_validate_json(body)
        except ValidationError as exc:
            raise NotAWaveform(f"derive answered something that is not a waveform: {_broken(exc)}") from exc
    detail = _detail(body)
    if status == HTTPStatus.UNPROCESSABLE_ENTITY:
        raise UnreadableMedia(detail)
    if status == HTTPStatus.NOT_FOUND:
        raise NotFoundError(detail)
    # The media door's refusal of the link is the person's answer (`derive.decodes` names it). `derive`'s refusal of this
    # pod (401, or 403 for a subject it does not admit) stays a 503: the person may read the cell, the viewer could not ask.
    if status == HTTPStatus.FORBIDDEN and detail.startswith("the media door refused this link"):
        raise ForbiddenError(detail)
    headers = {"Retry-After": retry_after} if status == HTTPStatus.SERVICE_UNAVAILABLE and retry_after and retry_after.isdigit() else None
    raise ServiceUnavailableError(f"derive answered {status}: {detail}", headers=headers)


__all__ = ["DERIVE_SECONDS", "Derive", "NotAWaveform", "StoppedWaiting", "UnreadableMedia", "peaks_table"]
