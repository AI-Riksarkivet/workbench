"""What the viewer asks `derive` and what `derive` answers: the one contract between the two (ADR 0043).

The viewer authorizes the person's read, signs a media link for the one cell, and asks `derive` with it
(:class:`PeaksAsked`, :class:`SpectrogramAsked`); `derive` reads the bytes through the viewer's signed media door and
answers the cell's waveform (:class:`Peaks`), its spectrogram's coarse levels (:class:`Spectrogram`) or one finer tile
of it (:class:`SpectrogramTile`) as JSON, which the viewer validates against these models before it keeps or serves
anything. So the viewer parses no media and no binary a parser wrote: only these models, each bounded.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Annotated, Final, Literal, Self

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


#: A signed media link's token, which names one cell and its expiry (`viewer.services.signed_media`).
MediaLink = Annotated[str, Field(min_length=1, max_length=4096, pattern=r"^[A-Za-z0-9_-]+\.[0-9]+\.[A-Za-z0-9_-]+$")]


class PeaksAsked(BaseModel):
    """The one cell whose waveform is asked for: a signed media link's token, which names the cell and its expiry."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    #: ``<payload>.<version>.<signature>`` as the viewer's signing door makes it (`viewer.services.signed_media`): `derive`
    #: appends it to the one media door it is configured with, and fetches nothing else.
    link: MediaLink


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


#: The pitch bands of a spectrogram: mel bands (HTK's scale, ``2595 log10(1 + hz / 700)``) from :attr:`Spectrogram.low_hz`
#: to :attr:`Spectrogram.high_hz`, band ``b`` centred at mel point ``b + 1`` of ``bands + 2`` evenly spaced over that
#: range, each a triangle reaching its neighbours' centres (`docs/design/renderer.md` §5.2).
SPECTRUM_BANDS: Final = 96
#: The time columns of one tile: a tile is ``bands`` bytes a column, column after column.
TILE_COLUMNS: Final = 4096
#: The most base columns a second: a base column is the fewest whole samples that last at least 1/100 s (480 at
#: 48 kHz, 441 at 44.1 kHz, 160 at 16 kHz), and its spectrum is read through a Hann window four columns long centred
#: on it, so a click is drawn in the column that holds it and its two neighbours on each side only faintly.
COLUMN_RATE: Final = 100
#: The most columns the coarsest-but-kept level a coarse build answers holds: it and every level above it are built
#: in one pass over the whole recording and kept in the viewer's answer budget; the levels finer than it are built a
#: tile at a time, for the stretch asked for. Four tiles: what a recording keeps is at most twice that many columns
#: (1.6 MB of cells at 96 bytes a column, whatever its length). Three hours at 100 base columns a second are 1,080,000,
#: so their coarse level is the seventh (8,438 columns of 1.28 s; 1.4 MB kept); anything under 164 s is coarse at the
#: base level, and needs no other build.
COARSE_COLUMNS: Final = 16_384
#: The bottom of the scale a spectrogram cell is sent on, in dB of full scale: 0 is this or quieter, 255 is a full-scale
#: sine's band.
SPECTRUM_FLOOR_DB: Final = -100.0
#: The most levels a spectrogram has: four hours of base columns at the finest rate folded to one tile is 9 levels;
#: the bound is for a header that claims more.
MAX_SPECTRUM_LEVELS: Final = 24
#: The most seconds of sound a spectrogram covers (`derive.spectrogram.MAX_SECONDS`).
MAX_SPECTRUM_SECONDS: Final = 4 * 3600
#: The most base columns: those seconds at the column rate, and one more for a column the last samples begin.
MAX_SPECTRUM_COLUMNS: Final = MAX_SPECTRUM_SECONDS * COLUMN_RATE + 1
#: The last tile any level has: the base level's, whose tiles are the most.
MAX_TILE: Final = -(-MAX_SPECTRUM_COLUMNS // TILE_COLUMNS) - 1
#: A Hann window spans this many base columns, centred on its column.
SPECTRUM_WINDOW_COLUMNS: Final = 4
#: The most samples one base column spans: a hundredth of a second at `MAX_SAMPLE_RATE`.
MAX_SAMPLES_PER_COLUMN: Final = -(-MAX_SAMPLE_RATE // COLUMN_RATE)


def _level_columns(columns: int, level: int) -> int:
    return -(-columns // (1 << level))


def spectrum_levels(columns: int) -> int:
    """How many levels a spectrogram of ``columns`` base columns has: down to the first that fits one tile."""
    levels = 1
    while _level_columns(columns, levels - 1) > TILE_COLUMNS:
        levels += 1
    return levels


def level_columns(columns: int, level: int) -> int:
    """The columns of level ``level``, each ``2 ** level`` base columns, anchored at the recording's start."""
    return _level_columns(columns, level)


def levels_of(columns: int, coarse_level: int) -> int:
    """How many levels a spectrogram of ``columns`` base columns built coarse at ``coarse_level`` has: down to the first
    that fits one tile, and never fewer than reach its coarse level, which a build chooses from the length its header
    names before it reads (a build cut early holds fewer columns than that level was chosen for)."""
    return max(spectrum_levels(columns), coarse_level + 1)


class SpectrogramAsked(BaseModel):
    """The one cell whose spectrogram is asked for: its coarse levels, or with ``level`` and ``tile`` one tile of a finer
    level."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    link: MediaLink
    level: int | None = Field(default=None, ge=0, lt=MAX_SPECTRUM_LEVELS)
    tile: int | None = Field(default=None, ge=0, le=MAX_TILE)

    @model_validator(mode="after")
    def _a_tile_names_both(self) -> Self:
        if (self.level is None) != (self.tile is None):
            raise ValueError("a tile is asked for by its level and its number together")
        return self


class Spectrogram(BaseModel):
    """A recording's spectrogram: how it is laid out, and the cells of its coarse levels.

    A base column is ``samples_per_column`` samples at ``sample_rate``, column ``i`` the samples ``[i * spc, (i + 1) *
    spc)`` counted from 0 on the media's own clock as the waveform's buckets are (:class:`Peaks`); ``columns`` of them
    cover what was decoded. Level ``k`` has a column for each ``2 ** k`` base columns, anchored at the recording's start,
    holding the mean power of those base columns in each band; ``levels`` levels go from the base to the first that fits
    one tile. A cell is ``255 * (dB - floor_db) / -floor_db`` clamped to 0..255, never a mean over channels: a column
    of the level a build reads the sound for (the coarse level, or a finer tile's level) is in each band the loudest
    channel's mean power over its base columns, and a column of a level above the coarse one is the mean of the two
    columns under it, each already the loudest channel's. So a sound on one channel of two is at full strength at every
    level, and a level above the coarse one may be brighter than the loudest channel's mean over its whole stretch where
    the loudest channel changes inside it (3 dB for a tone alternating between two channels).

    ``cells`` holds the levels from ``coarse_level`` to the last, each ``bands`` bytes a column, column after column,
    level after level. A level finer than ``coarse_level`` is built a tile at a time (:class:`SpectrogramTile`).
    ``audio`` is false for media with no sound: nothing decoded, no cells.
    """

    model_config = ConfigDict(frozen=True, extra="forbid", ser_json_bytes="base64", val_json_bytes="base64")

    duration: float = Field(ge=0, allow_inf_nan=False)
    decoded: float = Field(ge=0, allow_inf_nan=False)
    sample_rate: int = Field(ge=0, le=MAX_SAMPLE_RATE)
    samples_per_column: int = Field(ge=0, le=MAX_SAMPLES_PER_COLUMN)
    #: The Hann window's length in samples, centred on its column.
    window: int = Field(ge=0, le=SPECTRUM_WINDOW_COLUMNS * MAX_SAMPLES_PER_COLUMN)
    bands: int = Field(ge=0, le=SPECTRUM_BANDS)
    low_hz: float = Field(ge=0, allow_inf_nan=False)
    high_hz: float = Field(ge=0, allow_inf_nan=False)
    floor_db: float = Field(default=SPECTRUM_FLOOR_DB, ge=-160.0, lt=0.0, allow_inf_nan=False)
    columns: int = Field(ge=0, le=MAX_SPECTRUM_COLUMNS)
    levels: int = Field(ge=0, le=MAX_SPECTRUM_LEVELS)
    coarse_level: int = Field(ge=0, lt=MAX_SPECTRUM_LEVELS)
    audio: bool
    cells: bytes = Field(max_length=SPECTRUM_BANDS * 2 * (COARSE_COLUMNS + MAX_SPECTRUM_LEVELS))
    cut: Cut | None = None

    @model_validator(mode="after")
    def _cells_are_the_coarse_levels(self) -> Self:
        if self.decoded > self.duration:
            raise ValueError("decoded is longer than duration")
        if not self.audio:
            if self.cells or self.sample_rate or self.samples_per_column or self.columns or self.levels or self.decoded:
                raise ValueError("a spectrogram with no sound has no cells, no rate, no columns and nothing decoded")
            return self
        if self.sample_rate < 1 or self.samples_per_column < 1 or self.window < self.samples_per_column:
            raise ValueError("a spectrogram with sound names its sample rate, its samples per column and a window no shorter than a column")
        if self.bands != SPECTRUM_BANDS or not self.low_hz < self.high_hz <= self.sample_rate / 2:
            raise ValueError(f"a spectrogram has {SPECTRUM_BANDS} bands between two frequencies up to half its sample rate")
        if self.columns != -(-round(self.decoded * self.sample_rate) // self.samples_per_column):
            raise ValueError("columns are not the ones its decoded samples fill")
        if self.levels != levels_of(self.columns, self.coarse_level):
            raise ValueError("levels do not go from the base to the first that fits one tile, or to its coarse level")
        if self.coarse_level >= self.levels or level_columns(self.columns, self.coarse_level) > COARSE_COLUMNS:
            raise ValueError("the coarse level is no level of it, or holds more than a coarse level may")
        held = sum(level_columns(self.columns, level) for level in range(self.coarse_level, self.levels))
        if len(self.cells) != held * self.bands:
            raise ValueError("cells do not hold its coarse levels")
        return self


class SpectrogramTile(BaseModel):
    """Tile ``tile`` of level ``level``: its columns ``[tile * TILE_COLUMNS, ...)`` of that level, ``bands`` bytes each
    on :class:`Spectrogram`'s scale, column after column; fewer than :data:`TILE_COLUMNS` where the recording ends in
    it, or where ``cut`` says a bound stopped its build."""

    model_config = ConfigDict(frozen=True, extra="forbid", ser_json_bytes="base64", val_json_bytes="base64")

    level: int = Field(ge=0, lt=MAX_SPECTRUM_LEVELS)
    tile: int = Field(ge=0, le=MAX_TILE)
    columns: int = Field(ge=0, le=TILE_COLUMNS)
    bands: int = Field(ge=0, le=SPECTRUM_BANDS)
    cells: bytes = Field(max_length=SPECTRUM_BANDS * TILE_COLUMNS)
    cut: Cut | None = None

    @model_validator(mode="after")
    def _cells_are_its_columns(self) -> Self:
        if self.bands != SPECTRUM_BANDS or len(self.cells) != self.columns * self.bands:
            raise ValueError(f"cells are not {SPECTRUM_BANDS} bytes a column")
        return self


#: What `derive` makes of a cell: its waveform, its spectrogram's coarse levels, or one tile of a finer level.
type Derived = Literal["peaks", "spectrogram", "tile"]
#: The most bytes each of `derive`'s answers may be as JSON, which `derive` holds its decode's outcome to and the viewer
#: what it reads: the binary fields' base64 at their bounds and the rest of the model. A waveform's levels are at most
#: 1.44 MB in base64 (`MAX_BUCKETS`), a spectrogram's coarse levels 4.2 MB (twice `COARSE_COLUMNS` columns of
#: `SPECTRUM_BANDS` bytes), a tile's 0.52 MB.
ANSWER_JSON_BYTES: Final[Mapping[Derived, int]] = {"peaks": 2 * 1024 * 1024, "spectrogram": 5 * 1024 * 1024, "tile": 1024 * 1024}


__all__ = [
    "ANSWER_JSON_BYTES",
    "COARSE_COLUMNS",
    "COLUMN_RATE",
    "DERIVE_LINK_SECONDS",
    "FINEST_RATE",
    "FLOOR_DB",
    "MAX_BUCKETS",
    "MAX_SPECTRUM_COLUMNS",
    "MAX_SPECTRUM_LEVELS",
    "MAX_SPECTRUM_SECONDS",
    "MAX_TILE",
    "SPECTRUM_BANDS",
    "SPECTRUM_FLOOR_DB",
    "TILE_COLUMNS",
    "Cut",
    "Derived",
    "MediaLink",
    "Peaks",
    "PeaksAsked",
    "Spectrogram",
    "SpectrogramAsked",
    "SpectrogramTile",
    "level_columns",
    "levels_of",
    "spectrum_levels",
]
