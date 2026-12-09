"""What the viewer asks `derive` and what `derive` answers: the one contract between the two (ADR 0043).

The viewer authorizes the person's read, signs a media link for the one cell, and asks `derive` with it
(:class:`PeaksAsked`); `derive` reads the bytes through the viewer's signed media door and answers the cell's waveform
(:class:`Peaks`) as JSON, which the viewer validates against this model before it keeps or serves anything. So the
viewer parses no media and no binary a parser wrote: only this model, its ``levels`` bounded by :data:`MAX_BUCKETS`.
"""

from __future__ import annotations

from typing import Final, Literal

from pydantic import BaseModel, ConfigDict, Field


#: Buckets per second for a recording short enough to have them all (`MAX_BUCKETS` / this = one hour).
FINE_RATE: Final = 100
#: The most buckets one answer carries: three bytes each, so at most 1.08 MB.
MAX_BUCKETS: Final = 360_000
#: The bottom of the scale a level is sent on, in dBFS: a level of 0 is this or quieter, 255 is full scale.
FLOOR_DB: Final = -60.0
#: How long a link the viewer gives `derive` serves its cell: the decode's own deadline (`derive.peaks.DEADLINE_SECONDS`,
#: 120 s) and a decoder's start, with room to spare, and no longer.
DERIVE_LINK_SECONDS: Final = 180

type Cut = Literal["bytes", "length", "time"]


class PeaksAsked(BaseModel):
    """The one cell whose waveform is asked for: a signed media link's token, which names the cell and its expiry."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    #: ``<payload>.<version>.<signature>`` as the viewer's signing door makes it (`viewer.services.signed_media`): `derive`
    #: appends it to the one media door it is configured with, and fetches nothing else.
    link: str = Field(min_length=1, max_length=4096, pattern=r"^[A-Za-z0-9_-]+\.[0-9]+\.[A-Za-z0-9_-]+$")


class Peaks(BaseModel):
    """A recording's waveform levels.

    ``levels`` is unsigned bytes, three per bucket: the bucket's most negative sample's magnitude, its most
    positive sample, and its loudest channel's RMS, each ``255 * (dBFS - floor_db) / -floor_db`` clamped to 0..255,
    ``rate`` buckets per second from time 0. ``decoded`` is how many seconds the buckets cover, which falls short of
    ``duration`` only when ``cut`` says why. ``audio`` is false for a container with no sound: no buckets, and the
    duration still answered so a time axis can be drawn. On the wire ``levels`` is base64.
    """

    model_config = ConfigDict(frozen=True, extra="forbid", ser_json_bytes="base64", val_json_bytes="base64")

    duration: float = Field(ge=0, allow_inf_nan=False)
    decoded: float = Field(ge=0, allow_inf_nan=False)
    rate: float = Field(gt=0, allow_inf_nan=False)
    audio: bool
    floor_db: float = FLOOR_DB
    levels: bytes = Field(max_length=3 * MAX_BUCKETS)
    cut: Cut | None = None


__all__ = ["DERIVE_LINK_SECONDS", "FINE_RATE", "FLOOR_DB", "MAX_BUCKETS", "Cut", "Peaks", "PeaksAsked"]
