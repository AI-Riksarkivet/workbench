"""One decode, in a process of its own under an address-space limit: ``python -m derive.decode <address bytes>``.

THE LIMIT IS THE PROCESS'S, SO A DECODE THAT NEEDS MORE FAILS ITSELF. The serving process starts one of these per
request (`derive.decodes`) with its limit as its one argument and hands it a :class:`DecodeJob` on stdin. The first thing
it does is cap its own address space (``RLIMIT_AS``) at that limit, before it reads the job or loads FFmpeg, so every
mapping after it (FFmpeg's buffers, numpy's arrays, a decoder thread's stack) is counted. An allocation past the cap fails inside this process: FFmpeg answers
``ENOMEM``, which PyAV raises as a ``MemoryError``, as numpy does, and this process says so in its
:class:`DecodeOutcome` and ends. The container's memory limit is never reached (`derive.config`: every decode at its
whole cap beside the serving process fits under it), so the kernel kills nothing, and the serving process, and every
other decode, go on.

It writes exactly one :class:`DecodeOutcome` as JSON to stdout. Anything else (a crash in a decoder, a signal) is read
by the serving process as the decode having ended without an answer.
"""

from __future__ import annotations

import resource
import sys

import httpx
from pydantic import BaseModel, ConfigDict, Field

from derive.remote import MediaRefused, Refusal, RemoteCell
from workbench.derived_media import MAX_SPECTRUM_LEVELS, MAX_TILE, Derived, Peaks, Spectrogram, SpectrogramTile


class DecodeJob(BaseModel):
    """What one decode reads, and what it makes of it."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    #: The media door and the link's token: the one cell this decode reads.
    url: str
    #: The waveform, the spectrogram's coarse levels, or one tile of a finer level (``level`` and ``tile``).
    make: Derived = "peaks"
    level: int = Field(default=0, ge=0, lt=MAX_SPECTRUM_LEVELS)
    tile: int = Field(default=0, ge=0, le=MAX_TILE)


class DecodeOutcome(BaseModel):
    """Exactly one of: what was made, the door's refusal, why the media could not be decoded, or that it needed more
    memory than the decode may map."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    peaks: Peaks | None = None
    spectrogram: Spectrogram | None = None
    tile: SpectrogramTile | None = None
    refused: Refusal | None = None
    unreadable: str | None = None
    out_of_memory: bool = False


def _made(job: DecodeJob, cell: RemoteCell) -> DecodeOutcome:
    from derive.peaks import peaks_of
    from derive.spectrogram import coarse_of, tile_of

    if job.make == "spectrogram":
        return DecodeOutcome(spectrogram=coarse_of(cell))
    if job.make == "tile":
        return DecodeOutcome(tile=tile_of(cell, job.level, job.tile))
    return DecodeOutcome(peaks=peaks_of(cell))


def decode(job: DecodeJob) -> DecodeOutcome:
    """What ``job`` asks of the cell, or why there is none; FFmpeg is loaded here, under the limit already set."""
    import av

    try:
        with httpx.Client(follow_redirects=False) as client:
            return _made(job, RemoteCell(client, job.url))
    except MediaRefused as exc:
        return DecodeOutcome(refused=exc.refusal)
    except httpx.HTTPError as exc:
        return DecodeOutcome(refused=Refusal(status=502, detail=f"the media door could not be read: {type(exc).__name__}"))
    except MemoryError:
        return DecodeOutcome(out_of_memory=True)
    except av.FFmpegError as exc:
        return DecodeOutcome(unreadable=str(exc)[:500])
    except ValueError as exc:
        # PyAV's own refusal of a stream it cannot hand over: measured 2026-12-08 on av 19.0.2, a planar frame of eight
        # channels raises "plane index 8 out of range for 8 planes" from `AudioFrame.planes`.
        return DecodeOutcome(unreadable=str(exc)[:500])


def main() -> None:
    address_bytes = int(sys.argv[1])
    resource.setrlimit(resource.RLIMIT_AS, (address_bytes, address_bytes))
    job = DecodeJob.model_validate_json(sys.stdin.buffer.read())
    try:
        outcome = decode(job)
    except MemoryError:
        outcome = DecodeOutcome(out_of_memory=True)
    sys.stdout.write(outcome.model_dump_json())
    sys.stdout.flush()


if __name__ == "__main__":
    main()
