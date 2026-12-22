"""A document's waveform and spectrogram, asked of `derive` for one cell, and the waveform's answer the viewer keeps and
serves (ADR 0043; the spectrogram's answers are `viewer.services.spectrogram`).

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
from pydantic import BaseModel, HttpUrl, ValidationError

from workbench.arrow_answers import dictionary_encoded
from workbench.derived_media import ANSWER_JSON_BYTES, Cut, Peaks, PeaksAsked, Spectrogram, SpectrogramAsked, SpectrogramTile
from workbench.exceptions import DomainError, ForbiddenError, NotFoundError, ServiceUnavailableError
from workbench.governed.token_exchange import ServiceToken
from workbench.lancekit.read_summary import cut


#: The longest the viewer waits for `derive`: its decode's deadline and its process's start, then `derive`'s own kill
#: (`derive.decodes.KILL_AFTER_SECONDS`, 150 s) with room for the answer.
DERIVE_SECONDS: Final = 160.0
#: How often a waiting build asks whether anyone still wants it.
_POLL_SECONDS: Final = 0.25


class UnreadableMedia(DomainError):
    """A document's media is not where a waveform can be decoded from, or is in no container FFmpeg reads."""

    status_code = HTTPStatus.UNPROCESSABLE_ENTITY
    title = "Unprocessable Content"
    problem_type = "about:blank#unreadable-media"


class NotDerived(DomainError):
    """`derive` answered 200 with something the model asked for (:class:`workbench.derived_media.Peaks`,
    :class:`~workbench.derived_media.Spectrogram`, :class:`~workbench.derived_media.SpectrogramTile`) does not admit:
    nothing of it is kept or served, and the person is told which rule it broke."""

    status_code = HTTPStatus.BAD_GATEWAY
    title = "Bad Gateway"
    problem_type = "about:blank#not-derived"


class StoppedWaiting(Exception):
    """Every caller left while `derive` decoded; the call was cancelled."""


#: The bound that stopped a decode (`workbench.derived_media.Cut`), as an answer names it to a reader
#: (`workbench.lancekit.read_summary.cut`).
CUT_WORDS: Final[dict[Cut, str]] = {"bytes": "bytes a decode reads", "length": "length a decode covers", "time": "time a decode takes"}


def peaks_table(peaks: Peaks) -> pa.Table:
    """``peaks`` as its answer: one row, the levels a ``binary`` column the browser reads as bytes, the stream's sample
    rate and the samples one bucket spans as whole numbers, ``cut`` a closed text column (`docs/design/data-path.md` §5)."""
    if peaks.cut is not None:
        cut(CUT_WORDS[peaks.cut], f"stopped at {peaks.decoded:,.0f} of {peaks.duration:,.0f} s")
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


def _detail(body: bytes | bytearray) -> str:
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
    """`derive`'s doors, asked as this pod."""

    def __init__(self, url: HttpUrl, token_file: Path | None) -> None:
        self._url = f"{str(url).rstrip('/')}/api/v1"
        self._token = ServiceToken(path=token_file) if token_file is not None else None

    def peaks(self, link: str, stop: threading.Event) -> Peaks:
        """The waveform of the cell ``link`` names; called from a build's worker thread, the call made on the event loop.

        Raises:
            StoppedWaiting: ``stop`` was set (every caller left) before `derive` answered.
            UnreadableMedia: `derive` could not decode the media, and says why (422).
            NotFoundError: the cell holds nothing.
            ForbiddenError: the media door refused the link `derive` read with (its reader no longer reads the cell,
                or the link expired while `derive` waited for a decode slot), with the door's reason.
            NotDerived: `derive` answered something that is not a waveform, with the rule it broke (502).
            ServiceUnavailableError: `derive` is busy (its Retry-After passed on), unreachable or refused this pod.
        """
        return anyio.from_thread.run(
            self._made, "peaks", PeaksAsked(link=link), _Wanted(model=Peaks, noun="a waveform", limit=ANSWER_JSON_BYTES["peaks"]), stop
        )

    def spectrogram(self, link: str, stop: threading.Event) -> Spectrogram:
        """The coarse levels of the spectrogram of the cell ``link`` names; raises as :meth:`peaks` does."""
        asked = SpectrogramAsked(link=link)
        return anyio.from_thread.run(
            self._made, "spectrogram", asked, _Wanted(model=Spectrogram, noun="a spectrogram", limit=ANSWER_JSON_BYTES["spectrogram"]), stop
        )

    def tile(self, link: str, level: int, tile: int, stop: threading.Event) -> SpectrogramTile:
        """Tile ``tile`` of level ``level`` of the spectrogram of the cell ``link`` names; raises as :meth:`peaks` does,
        and :class:`NotDerived` for a tile other than the one asked for."""
        asked = SpectrogramAsked(link=link, level=level, tile=tile)
        made = anyio.from_thread.run(
            self._made, "spectrogram", asked, _Wanted(model=SpectrogramTile, noun="a spectrogram tile", limit=ANSWER_JSON_BYTES["tile"]), stop
        )
        if (made.level, made.tile) != (level, tile):
            raise NotDerived(f"derive answered tile {made.tile} of level {made.level} for tile {tile} of level {level}")
        return made

    async def _made[M: BaseModel](self, door: str, asked: BaseModel, wanted: _Wanted[M], stop: threading.Event) -> M:
        call = asyncio.ensure_future(self._ask(door, asked, wanted))
        while True:
            done, _ = await asyncio.wait({call}, timeout=_POLL_SECONDS)
            if done:
                return call.result()
            if stop.is_set():
                call.cancel()
                raise StoppedWaiting

    async def _ask[M: BaseModel](self, door: str, asked: BaseModel, wanted: _Wanted[M]) -> M:
        headers = {"Authorization": f"Bearer {self._token.read()}"} if self._token is not None else {}
        body = bytearray()
        try:
            async with (
                httpx.AsyncClient(timeout=httpx.Timeout(DERIVE_SECONDS, connect=5.0), follow_redirects=False) as client,
                client.stream("POST", f"{self._url}/{door}", json=asked.model_dump(), headers=headers) as answer,
            ):
                async for chunk in answer.aiter_bytes():
                    body += chunk
                    if len(body) > wanted.limit:
                        raise ServiceUnavailableError(f"derive answered more than {wanted.limit} bytes")
                status, retry_after = answer.status_code, answer.headers.get("retry-after")
        except httpx.HTTPError as exc:
            raise ServiceUnavailableError(f"derive could not be asked: {type(exc).__name__}", headers={"Retry-After": "5"}) from exc
        return _answer(status, body, retry_after, wanted)


class _Wanted[M: BaseModel](BaseModel):
    """What a door of `derive`'s answers: its model, what the person is told it is not when it breaks a rule, and the
    most bytes it may be."""

    model: type[M]
    noun: str
    limit: int


def _answer[M: BaseModel](status: int, body: bytearray, retry_after: str | None, wanted: _Wanted[M]) -> M:
    if status == HTTPStatus.OK:
        try:
            return wanted.model.model_validate_json(body)
        except ValidationError as exc:
            raise NotDerived(f"derive answered something that is not {wanted.noun}: {_broken(exc)}") from exc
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


__all__ = ["DERIVE_SECONDS", "Derive", "NotDerived", "StoppedWaiting", "UnreadableMedia", "peaks_table"]
