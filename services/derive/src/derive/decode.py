"""One decode in a process of its own, under an address-space limit: ``python -m derive.decode <address bytes>``.

The process reads a :class:`DecodeJob` as JSON from stdin and writes one :class:`DecodeOutcome` as JSON to stdout.

It caps its own address space (``RLIMIT_AS``) before it reads the job or loads FFmpeg, so everything the decode maps
counts, and a decode that needs more fails here and says so. That is why FFmpeg, and the modules that load it, are
imported inside functions.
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

    #: The cell's address: the media door, and the link's token.
    url: str
    #: ``level`` and ``tile`` are read only where this is ``tile``.
    make: Derived = "peaks"
    level: int = Field(default=0, ge=0, lt=MAX_SPECTRUM_LEVELS)
    tile: int = Field(default=0, ge=0, le=MAX_TILE)


class DecodeOutcome(BaseModel):
    """What came of a decode, in exactly one field: what it made, or why it made nothing."""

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
    """What ``job`` asks of its cell, or why it cannot be made."""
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
        # PyAV's own refusal of a stream it cannot hand over, such as planar sound of eight channels (19.0.2).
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
