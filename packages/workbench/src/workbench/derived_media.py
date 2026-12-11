"""What the viewer asks `derive` and what `derive` answers: the one contract between the two (ADR 0043).

The viewer authorizes the person's read, signs a media link for the one cell, and asks `derive` with it
(:class:`PeaksAsked`); `derive` reads the bytes through the viewer's signed media door and answers the cell's waveform
(:class:`Peaks`) as JSON, which the viewer validates against this model before it keeps or serves anything. So the
viewer parses no media and no binary a parser wrote: only this model, its ``levels`` bounded by :data:`MAX_BUCKETS`.
"""

from __future__ import annotations

from typing import Final, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator


#: The most buckets a second a waveform has: a bucket is never shorter than a millisecond of whole samples (48 at
#: 48 kHz, 8 at 8 kHz), which a recording up to `MAX_BUCKETS` / this = six minutes gets; a longer one gets the fewest
#: samples a bucket that keep it within `MAX_BUCKETS` (an hour: 100 buckets a second). Measured 2026-12-11
#: (`derive.peaks`): at the strip's two pixels a bucket a millisecond shows 0.37 s across 734 pixels, where a 20 ms
#: region is 40 pixels wide; a finer bucket holds under 8 samples at 8 kHz, too few for an RMS to mean a level.
FINEST_RATE: Final = 1000
#: The most buckets one answer carries: three bytes each, so at most 1.08 MB.
MAX_BUCKETS: Final = 360_000
#: The most samples a second a waveform names: past any rate a codec FFmpeg decodes carries (DSD's 22.5 MHz included).
MAX_SAMPLE_RATE: Final = 2**25
#: The most samples one bucket spans: four hours (`derive.peaks.MAX_SECONDS`) at `MAX_SAMPLE_RATE` in one bucket.
MAX_SAMPLES_PER_BUCKET: Final = 2**39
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
    positive sample, and its loudest channel's RMS, each ``255 * (dBFS - floor_db) / -floor_db`` clamped to 0..255.
    Bucket ``i`` holds the samples ``[i * samples_per_bucket, (i + 1) * samples_per_bucket)`` at ``sample_rate``
    samples a second, counted from 0 on the media's own clock (a soundtrack whose first frame is stamped later is
    silence until it does), so a bucket's edges are whole sample numbers and the recording's own time base needs no second request;
    the last bucket holds what is left. ``decoded`` is how many seconds the buckets cover, which falls short of
    ``duration`` only when ``cut`` says why or the sound ends before the media does. ``audio`` is false for a container
    with no sound: no buckets, both counts 0, and the duration still answered so a time axis can be drawn.

    `derive` answers this model as JSON to the viewer, ``levels`` base64 there and nowhere else: the viewer's own answer
    to a browser is Arrow, the levels a binary cell (`viewer.services.waveform.peaks_table`). The viewer keeps what it
    validated per document version, so everything a reader of the answer relies on is held here: an answer that breaks
    any of it is refused whole.
    """

    model_config = ConfigDict(frozen=True, extra="forbid", ser_json_bytes="base64", val_json_bytes="base64")

    duration: float = Field(ge=0, allow_inf_nan=False)
    decoded: float = Field(ge=0, allow_inf_nan=False)
    sample_rate: int = Field(ge=0, le=MAX_SAMPLE_RATE)
    samples_per_bucket: int = Field(ge=0, le=MAX_SAMPLES_PER_BUCKET)
    audio: bool
    #: Below 0 (0 dBFS is the top of the scale) and no lower than a 24-bit sample's range, past which a byte's step
    #: (0.57 dB at -144) says nothing.
    floor_db: float = Field(default=FLOOR_DB, ge=-144.0, lt=0.0, allow_inf_nan=False)
    levels: bytes = Field(max_length=3 * MAX_BUCKETS)
    cut: Cut | None = None

    @model_validator(mode="after")
    def _levels_are_what_was_decoded(self) -> Self:
        buckets, odd = divmod(len(self.levels), 3)
        if odd:
            raise ValueError("levels is three bytes a bucket")
        if self.decoded > self.duration:
            raise ValueError("decoded is longer than duration")
        if not self.audio:
            if buckets or self.sample_rate or self.samples_per_bucket or self.decoded:
                raise ValueError("a waveform with no sound has no levels, no sample rate, no samples per bucket and nothing decoded")
            return self
        if self.sample_rate < 1 or self.samples_per_bucket < 1:
            raise ValueError("a waveform with sound names its sample rate and its samples per bucket")
        # `decoded` is a whole number of samples over the rate, and both are far below 2**53, so the product is that
        # number again to within a rounding: the buckets are exactly the ones those samples fill, the last one short.
        samples = round(self.decoded * self.sample_rate)
        if buckets != -(-samples // self.samples_per_bucket):
            raise ValueError("levels does not hold the buckets its decoded samples fill")
        return self


__all__ = ["DERIVE_LINK_SECONDS", "FINEST_RATE", "FLOOR_DB", "MAX_BUCKETS", "Cut", "Peaks", "PeaksAsked"]
