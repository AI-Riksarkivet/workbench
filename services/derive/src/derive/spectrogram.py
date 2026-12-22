"""A recording's spectrogram: how loud each band of pitch is in each short stretch of time, decoded from its blob.

:func:`coarse_of` reads the whole recording once, and makes the finest level that fits `COARSE_COLUMNS` and every level
above it. :func:`tile_of` makes one tile of a finer level, and reads only the stretch it covers.
:class:`workbench.derived_media.Spectrogram` describes the columns, the levels and the cells.

A build that reaches `MAX_READ_BYTES`, `MAX_SECONDS` or `DEADLINE_SECONDS` answers what it has, and names the bound in
``cut``.
"""

from __future__ import annotations

import io
import math
import time
from collections.abc import Callable, Iterator
from typing import Final

import av
import numpy as np
from av.audio.stream import AudioStream
from av.container import InputContainer
from pydantic import BaseModel

from derive.peaks import BoundedReader, duration_of
from workbench.derived_media import (
    COARSE_COLUMNS,
    COLUMN_RATE,
    SPECTRUM_BANDS,
    SPECTRUM_FLOOR_DB,
    TILE_COLUMNS,
    Cut,
    Spectrogram,
    SpectrogramTile,
    level_columns,
    levels_of,
)


#: The most seconds of sound decoded.
MAX_SECONDS: Final = 4 * 3600
#: The most bytes read from the blob, those read again after a seek included.
MAX_READ_BYTES: Final = 2 * 1024**3
#: The longest a build may take. Three hours of 48 kHz stereo Opus took 29 s on one core (2026-12-14).
DEADLINE_SECONDS: Final = 120.0
#: How many packets are read between two looks at the deadline.
_CHECK_EVERY: Final = 64
#: The most values (columns by FFT length by channels) transformed at once: 4 s of 48 kHz stereo, which hold about 40 MB.
#: A higher rate takes fewer columns at a time, since 4 s of 192 kHz stereo passed the 512 MiB a decode may map
#: (2026-12-14).
_TRANSFORM_VALUES: Final = 400 * 2_048 * 2
#: Added to the length the header states when the coarse level is chosen, as `derive.peaks` does for its buckets.
_SLACK_SECONDS: Final = 1
#: How far before a tile's first sample a seek aims, for the decoder to settle: Opus asks for 80 ms, and an AAC frame is
#: 1,024 samples.
_PREROLL_SECONDS: Final = 0.5
#: A column past any recording's last.
_NO_END: Final = 2**62
#: The length of the Hann window, in columns.
_WINDOW_COLUMNS: Final = 4


def samples_per_column(sample_rate: int) -> int:
    """The samples one base column spans: the fewest that last at least 1/`COLUMN_RATE` s."""
    return math.ceil(sample_rate / COLUMN_RATE)


def _mel(hz: np.ndarray | float) -> np.ndarray:
    return 2595.0 * np.log10(1.0 + np.asarray(hz, dtype=np.float64) / 700.0)


def _hz(mel: np.ndarray) -> np.ndarray:
    return 700.0 * (10.0 ** (mel / 2595.0) - 1.0)


class _Transform(BaseModel, arbitrary_types_allowed=True):
    """What turns windows of a stream's samples into band powers."""

    spc: int
    window: np.ndarray
    n_fft: int
    #: Each band's triangle over the spectrum's bins, as bins by bands.
    bands: np.ndarray
    #: The power of a full-scale sine, which :meth:`powers` divides by.
    norm: float
    high_hz: float

    @classmethod
    def of(cls, sample_rate: int) -> _Transform:
        spc = samples_per_column(sample_rate)
        length = _WINDOW_COLUMNS * spc
        n_fft = 1 << (length - 1).bit_length()
        window = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(length) / length)).astype(np.float32)
        high = sample_rate / 2
        centres = _hz(np.linspace(_mel(0.0), _mel(high), SPECTRUM_BANDS + 2))
        bins = np.arange(n_fft // 2 + 1) * sample_rate / n_fft
        lower, centre, upper = centres[:-2, None], centres[1:-1, None], centres[2:, None]
        weights = np.maximum(0.0, np.minimum((bins - lower) / (centre - lower), (upper - bins) / (upper - centre)))
        # A low band may be narrower than the spacing of the bins. It reads the bin nearest its centre, so none is always empty.
        empty = weights.sum(axis=1) == 0
        weights[empty, np.abs(bins[None, :] - centres[1:-1][empty, None]).argmin(axis=1)] = 1.0
        return cls(spc=spc, window=window, n_fft=n_fft, bands=weights.T.astype(np.float32), norm=float(window.sum() / 2) ** 2, high_hz=high)

    def batch(self, channels: int) -> int:
        """How many columns are transformed at once, within `_TRANSFORM_VALUES`."""
        return max(1, _TRANSFORM_VALUES // (self.n_fft * channels))

    def chunk(self, channels: int) -> int:
        """How many samples a batch reads: its columns' own, and the rest of the last one's window."""
        return self.batch(channels) * self.spc + len(self.window)

    def start(self, column: int) -> int:
        """The first sample of a base column's window, which is centred on the column and so starts before 0 for the first two."""
        return column * self.spc + self.spc // 2 - len(self.window) // 2

    def powers(self, samples: np.ndarray, count: int) -> np.ndarray:
        """The power of the next ``count`` base columns, as channels by columns by the spectrum's bins; a full-scale sine reads 1.

        ``samples`` is channels by samples, from the first sample of the first column's window on. The bins are summed into
        bands once columns are joined (:class:`_Columns`), which costs less and gives the same means.
        """
        length = len(self.window)
        frames = np.lib.stride_tricks.sliding_window_view(samples, length, axis=1)[:, : (count - 1) * self.spc + 1 : self.spc]
        spectra = np.fft.rfft(frames * self.window, n=self.n_fft, axis=2)
        power = np.square(spectra.real) + np.square(spectra.imag)
        power *= np.float32(1 / self.norm)
        return power


class _Columns:
    """Base columns joined ``2 ** level`` at a time: each channel's mean power in each band, then the loudest channel's.

    Past ``limit`` columns, those made are joined in pairs and each later one is twice as long, so a recording longer than
    its header states stays within the limit. Such a pair is the mean of two columns, each already its loudest channel's.
    """

    def __init__(self, level: int, first: int, bands: np.ndarray, limit: int | None = None) -> None:
        self.level = level
        self._bands = bands
        self.limit = limit
        #: The next base column expected.
        self.at = first
        self.done: list[np.ndarray] = []
        self.count = 0
        self._sum: np.ndarray | None = None
        self._held = 0
        #: The odd column a fold left over, until the next one made completes its pair.
        self._half: np.ndarray | None = None

    def add(self, powers: np.ndarray) -> None:
        """Take in the ``powers`` of the base columns from :attr:`at` on, as :meth:`_Transform.powers` answers them."""
        taken = 0
        total = powers.shape[1]
        while taken < total:
            size = 1 << self.level
            room = size - (self.at % size)
            if self._held == 0 and room == size and total - taken >= size:
                whole = (total - taken) // size
                part = powers[:, taken : taken + whole * size]
                taken += whole * size
                self.at += whole * size
                self._keep((part.reshape(part.shape[0], whole, size, part.shape[2]).mean(axis=2) @ self._bands).max(axis=0))
                continue
            step = min(room, total - taken)
            part = powers[:, taken : taken + step].sum(axis=1)
            self._sum = part if self._sum is None else self._sum + part
            self._held += step
            taken += step
            self.at += step
            if self.at % size == 0:
                self._flush()

    def _flush(self) -> None:
        if self._sum is None:
            return
        joined = ((self._sum / self._held) @ self._bands).max(axis=0)[None, :]
        self._sum, self._held = None, 0
        self._keep(joined)

    def _keep(self, joined: np.ndarray) -> None:
        joined = joined.astype(np.float32)
        if self._half is not None:
            joined[0] = (self._half + joined[0]) / 2
            self._half = None
        self.done.append(joined)
        self.count += joined.shape[0]
        if self.limit is not None and self.count > self.limit:
            made = self.joined()
            if made.shape[0] % 2:
                self._half, made = made[-1], made[:-1]
            self.done = [made.reshape(-1, 2, made.shape[1]).mean(axis=1)]
            self.count = self.done[0].shape[0]
            self.level += 1

    def finish(self) -> np.ndarray:
        """Every column made, the one in hand as far as it goes included."""
        self._flush()
        if self._half is not None:
            self.done.append(self._half[None, :])
            self.count += 1
            self._half = None
        return self.joined()

    def joined(self) -> np.ndarray:
        return np.concatenate(self.done) if self.done else np.zeros((0, SPECTRUM_BANDS), dtype=np.float32)


def _halved(columns: np.ndarray) -> np.ndarray:
    """Columns joined in pairs by their mean power; an odd last one stays as it is."""
    even = columns.shape[0] - columns.shape[0] % 2
    pairs = columns[:even].reshape(-1, 2, columns.shape[1]).mean(axis=1)
    return np.concatenate([pairs, columns[even:]]) if even < columns.shape[0] else pairs


def _cells(columns: np.ndarray, floor_db: float) -> bytes:
    """Columns of band powers as bytes on the decibel scale, column after column."""
    with np.errstate(divide="ignore"):
        decibels = 10 * np.log10(columns)
    scaled = np.round(255 * (decibels - floor_db) / -floor_db)
    return np.clip(np.nan_to_num(scaled, nan=0.0, neginf=0.0), 0, 255).astype(np.uint8).tobytes()


class _Window:
    """The decoded samples that the next columns' windows need."""

    def __init__(self, transform: _Transform, channels: int, column: int) -> None:
        self._transform = transform
        self._channels = channels
        self.column = column
        self.at = transform.start(column)
        #: As they came, joined only when the transform reads them.
        self._parts: list[np.ndarray] = []
        self.held = 0

    def put(self, planes: np.ndarray, at: int) -> None:
        """Hold ``planes`` (channels by samples), whose first sample is sample ``at``, with silence for a gap before them.

        What lies before the next column's window is dropped. A gap is held whole, so the caller hands a long one over in parts.
        """
        end = self.at + self.held
        if at > end:
            self._add(np.zeros((self._channels, at - end), dtype=np.float32))
        elif at < end:
            planes = planes[:, end - at :]
        if planes.shape[1]:
            self._add(planes)

    def _add(self, planes: np.ndarray) -> None:
        self._parts.append(planes)
        self.held += planes.shape[1]

    def _samples(self) -> np.ndarray:
        if len(self._parts) != 1:
            self._parts = [np.concatenate(self._parts, axis=1) if self._parts else np.zeros((self._channels, 0), dtype=np.float32)]
        return self._parts[0]

    def ready(self, *, until: int, ending: int | None = None) -> int:
        """How many columns, from :attr:`column` up to ``until``, have their whole window held.

        With ``ending``, the sample after the sound's last, every column that begins before it counts, its window filled with
        silence.
        """
        t = self._transform
        held_to = self.at + self.held
        if ending is None:
            whole = (held_to - t.start(self.column) - len(t.window)) // t.spc + 1
        else:
            whole = min(-(-ending // t.spc), until) - self.column
            short = t.start(self.column + whole - 1) + len(t.window) - held_to if whole > 0 else 0
            if short > 0:
                self._add(np.zeros((self._channels, short), dtype=np.float32))
        return max(0, min(whole, until - self.column))

    def taken(self, count: int) -> Iterator[np.ndarray]:
        """The spectra of the next ``count`` columns, a batch at a time."""
        batch = self._transform.batch(self._channels)
        while count > 0:
            yield self.take(min(count, batch))
            count -= batch

    def take(self, count: int) -> np.ndarray:
        """The spectra of the next ``count`` columns; samples that no later window needs are dropped."""
        t = self._transform
        powers = t.powers(self._samples(), count)
        self.column += count
        drop = t.start(self.column) - self.at
        self._parts = [self._parts[0][:, drop:]]
        self.held -= drop
        self.at += drop
        return powers


class _Decoded(BaseModel):
    """Where a decode ended, as the sample after the last one read, and the bound that stopped it, if one did."""

    ending: int
    cut: Cut | None


class _Sound:
    """A cell's sound decoded as planar float at its own rate, within the bounds."""

    def __init__(
        self, container: InputContainer, stream: AudioStream, sample_rate: int, transform: _Transform, reader: BoundedReader, check: Callable[[], None]
    ) -> None:
        self._container = container
        self._stream = stream
        self.sample_rate = sample_rate
        self._reader = reader
        self._check = check
        self._started = time.monotonic()
        self.channels = stream.codec_context.layout.nb_channels or 1
        #: The samples one batch of the transform reads, and the most silence handed over at once.
        self.chunk = transform.chunk(self.channels)
        self.decoded: _Decoded | None = None

    def _expired(self) -> bool:
        self._check()
        return time.monotonic() - self._started > DEADLINE_SECONDS

    def _placed(self, frame: av.AudioFrame, start: int) -> int:
        """The sample the first decoded ``frame`` begins at, by its own time."""
        stream = self._stream
        if frame.pts is None or stream.time_base is None:
            if start > 0:
                raise ValueError("the sound's frames carry no time, so a stretch of it cannot be found")
            return 0
        return min(max(0, round(float(frame.pts * stream.time_base) * self.sample_rate)), MAX_SECONDS * self.sample_rate)

    def _silence(self, start: int, until: int) -> Iterator[tuple[np.ndarray, int]]:
        """Silence from sample ``start`` to ``until``, in parts, since sound may be stamped hours in."""
        step = self.chunk
        for at in range(start, until, step):
            if self._expired():
                raise _OutOfTime
            yield np.zeros((self.channels, min(step, until - at)), dtype=np.float32), at

    def frames(self, start: int, end: int | None) -> Iterator[tuple[np.ndarray, int]]:
        """Each frame's planes and the number of its first sample, until sample ``end`` is held or the sound ends.

        With ``start`` past 0 the read begins at the frame a seek lands on. Only the first frame read is placed by its own time,
        and each later one follows the one before it (`derive.peaks` says why). So after a gap in the sound's times a whole read
        and a tile differ: the whole read closes the gap, and a tile that seeks past it does not.

        :attr:`decoded` is set when the frames are read.
        """
        stream, rate = self._stream, self.sample_rate
        max_samples = MAX_SECONDS * rate
        if start > 0 and stream.time_base is not None:
            target = max(0.0, start / rate - _PREROLL_SECONDS)
            self._container.seek(int(target / stream.time_base), stream=stream, backward=True, any_frame=False)
        planar = av.AudioResampler(format="fltp", layout=stream.codec_context.layout, rate=rate)
        stream.codec_context.thread_type = "AUTO"
        at: int | None = None
        cut: Cut | None = None

        def planes(frames: list[av.AudioFrame]) -> Iterator[tuple[np.ndarray, int]]:
            nonlocal at
            for out in frames:
                if at is None:
                    return
                samples = min(out.samples, max_samples - at)
                if samples <= 0:
                    return
                yield np.stack([np.frombuffer(data, dtype=np.float32, count=samples) for data in out.planes]), at
                at += samples

        try:
            for n, packet in enumerate(self._container.demux()):
                if n % _CHECK_EVERY == 0 and self._expired():
                    raise _OutOfTime
                if packet.stream is not stream:
                    continue
                for frame in packet.decode():
                    if isinstance(frame, av.AudioFrame):
                        if at is None:
                            # Placed before resampling, which may answer in another time base.
                            at = self._placed(frame, start)
                            yield from self._silence(start, at)
                        yield from planes(planar.resample(frame))
                if at is not None and (at >= max_samples or (end is not None and at >= end)):
                    cut = "length" if at >= max_samples else None
                    break
            else:
                yield from planes(planar.resample(None))
                if self._reader.exhausted:
                    cut = "bytes"
        except _OutOfTime:
            cut = "time"
        self.decoded = _Decoded(ending=at or 0, cut=cut)


class _OutOfTime(Exception):
    """The deadline passed."""


def _opened(source: io.RawIOBase | io.BufferedIOBase) -> tuple[BoundedReader, io.BufferedReader]:
    reader = BoundedReader(source, MAX_READ_BYTES)
    return reader, io.BufferedReader(reader, buffer_size=1 << 20)


def _rate_of(stream: AudioStream) -> int:
    rate = stream.codec_context.sample_rate or stream.rate
    if not rate:
        # A guessed rate would place every column at a wrong time.
        raise ValueError("the sound stream names no sample rate")
    return int(rate)


def _no_sound(duration: float) -> Spectrogram:
    return Spectrogram(
        duration=duration, decoded=0.0, sample_rate=0, samples_per_column=0, window=0, bands=SPECTRUM_BANDS, low_hz=0.0, high_hz=0.0,
        columns=0, levels=0, coarse_level=0, audio=False, cells=b"",
    )  # fmt: skip


def _coarse_level(duration: float, spc: int, sample_rate: int) -> int:
    columns = math.ceil((min(duration, MAX_SECONDS) + _SLACK_SECONDS) * sample_rate / spc)
    level = 0
    while level_columns(columns, level) > COARSE_COLUMNS:
        level += 1
    return level


def coarse_of(source: io.RawIOBase | io.BufferedIOBase, *, check: Callable[[], None] = lambda: None) -> Spectrogram:
    """The spectrogram's coarse levels, from one pass over the media ``source`` holds.

    ``check`` is called between packets, and may raise to end the build.

    Raises:
        av.FFmpegError: ``source`` is no media that FFmpeg opens or decodes.
        ValueError: The sound names no sample rate.
    """
    reader, buffered = _opened(source)
    with av.open(buffered, mode="r") as container:
        stream = container.streams.audio[0] if container.streams.audio else None
        duration = duration_of(container, stream)
        if stream is None:
            return _no_sound(duration)
        rate = _rate_of(stream)
        transform = _Transform.of(rate)
        sound = _Sound(container, stream, rate, transform, reader, check)
        columns = _Columns(_coarse_level(duration, transform.spc, rate), 0, transform.bands, COARSE_COLUMNS)
        window = _Window(transform, sound.channels, 0)
        for planes, at in sound.frames(0, None):
            window.put(planes, at)
            if window.held >= sound.chunk and (ready := window.ready(until=_NO_END)):
                for powers in window.taken(ready):
                    columns.add(powers)
        decoded = sound.decoded or _Decoded(ending=0, cut=None)
        for powers in window.taken(window.ready(until=_NO_END, ending=decoded.ending)):
            columns.add(powers)
        coarse = columns.finish()
    base = -(-decoded.ending // transform.spc)
    count = levels_of(base, columns.level)
    levels = [coarse]
    for _ in range(columns.level + 1, count):
        levels.append(_halved(levels[-1]))
    return Spectrogram(
        duration=max(duration, decoded.ending / rate),
        decoded=decoded.ending / rate,
        sample_rate=rate,
        samples_per_column=transform.spc,
        window=len(transform.window),
        bands=SPECTRUM_BANDS,
        low_hz=0.0,
        high_hz=transform.high_hz,
        floor_db=SPECTRUM_FLOOR_DB,
        columns=base,
        levels=count,
        coarse_level=columns.level,
        audio=True,
        cells=b"".join(_cells(level, SPECTRUM_FLOOR_DB) for level in levels),
        cut=decoded.cut,
    )


def tile_of(source: io.RawIOBase | io.BufferedIOBase, level: int, tile: int, *, check: Callable[[], None] = lambda: None) -> SpectrogramTile:
    """Tile ``tile`` of level ``level``, decoded from a seek to just before the stretch it covers.

    A tile of the base level covers 41 s of sound, and a tile of each level above it twice as much. The largest of a
    three-hour recording covers 44 minutes, and took 7.5 s (2026-12-20).

    Raises:
        av.FFmpegError: ``source`` is no media that FFmpeg opens or decodes.
        ValueError: The media has no sound, or the sound names no sample rate or no time to seek by.
    """
    reader, buffered = _opened(source)
    with av.open(buffered, mode="r") as container:
        if not container.streams.audio:
            raise ValueError("the media has no sound, so its spectrogram has no tiles")
        stream = container.streams.audio[0]
        rate = _rate_of(stream)
        transform = _Transform.of(rate)
        sound = _Sound(container, stream, rate, transform, reader, check)
        first = tile * TILE_COLUMNS << level
        last = first + (TILE_COLUMNS << level)
        columns = _Columns(level, first, transform.bands)
        window = _Window(transform, sound.channels, first)
        end = transform.start(last - 1) + len(transform.window)
        for planes, at in sound.frames(max(0, transform.start(first)), end):
            window.put(planes, at)
            if window.held >= sound.chunk and (ready := window.ready(until=last)):
                for powers in window.taken(ready):
                    columns.add(powers)
        decoded = sound.decoded or _Decoded(ending=0, cut=None)
        held_to = window.at + window.held
        for powers in window.taken(window.ready(until=last, ending=None if held_to >= end else decoded.ending)):
            columns.add(powers)
        cells = columns.finish()
    return SpectrogramTile(
        level=level,
        tile=tile,
        columns=cells.shape[0],
        bands=SPECTRUM_BANDS,
        cells=_cells(cells, SPECTRUM_FLOOR_DB),
        # A stretch read whole is not cut, whatever stopped the decode after it.
        cut=decoded.cut if held_to < end else None,
    )


__all__ = ["DEADLINE_SECONDS", "MAX_READ_BYTES", "MAX_SECONDS", "coarse_of", "samples_per_column", "tile_of"]
