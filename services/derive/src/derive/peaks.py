"""A recording's waveform: how loud its sound is in each short stretch of time, decoded once from its blob.

Every stretch, or bucket, covers the same whole number of samples. Bucket 0 begins at second 0 of the media's own clock,
which is what a media element's ``currentTime`` counts, so sound that starts later begins as silence.
:class:`workbench.derived_media.Peaks` describes the answer.

The sound is reduced as it is decoded, so a recording is never held whole.
"""

from __future__ import annotations

import io
import math
import time
from collections.abc import Buffer, Callable
from typing import Final, override

import av
import numpy as np
from av.audio.stream import AudioStream
from av.container import InputContainer
from pydantic import BaseModel

from workbench.derived_media import FINEST_RATE, FLOOR_DB, MAX_BUCKETS, Cut, Peaks


#: The most seconds of sound decoded.
MAX_SECONDS: Final = 4 * 3600
#: The most bytes read from the blob. A film's pictures are read past, and count too.
MAX_READ_BYTES: Final = 2 * 1024**3
#: The longest a decode may take.
DEADLINE_SECONDS: Final = 120.0
#: How many packets are read between two looks at the deadline.
_CHECK_EVERY: Final = 64
#: How many seconds of sound are reduced at once. Ten minutes of AAC took 0.05 s to reduce like this, and 0.24 s one
#: frame at a time (2026-12-22).
_REDUCE_SECONDS: Final = 4
#: Added to the length the header states when the bucket size is chosen. Sound that runs past a full `MAX_BUCKETS` has
#: its buckets folded in pairs, so without this a header one frame short could cost half the detail.
_SLACK_SECONDS: Final = 1
#: The demuxers that state when the media ends on its own clock. The others state how long it lasts from its start: for
#: sound from 2 s to 5 s, Matroska and WebM state 5.016 s, Ogg 5.0145 s and MP4 3.029 s (PyAV 19.0.2).
_STATES_ITS_END: Final = frozenset({"matroska,webm", "ogg"})


class BoundedReader(io.RawIOBase):
    """``source``, which ends once ``limit`` bytes were read from it, those read again after a seek included."""

    def __init__(self, source: io.RawIOBase | io.BufferedIOBase, limit: int) -> None:
        self._source = source
        self._limit = limit
        self.read_bytes = 0
        self.exhausted = False

    @override
    def readable(self) -> bool:
        return True

    @override
    def seekable(self) -> bool:
        return True

    @override
    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        return self._source.seek(offset, whence)

    @override
    def tell(self) -> int:
        return self._source.tell()

    @override
    def readinto(self, buffer: Buffer, /) -> int:
        room = self._limit - self.read_bytes
        if room <= 0:
            self.exhausted = True
            return 0
        whole = memoryview(buffer).cast("B")
        view = whole[: min(len(whole), room)]
        data = self._source.read(len(view))
        n = len(data)
        view[:n] = data
        self.read_bytes += n
        return n


def _samples_per_bucket(duration: float, sample_rate: int) -> int:
    """The samples one bucket spans: the fewest that keep ``duration`` seconds and `_SLACK_SECONDS` more within `MAX_BUCKETS`.

    It is never less than a millisecond's (`FINEST_RATE`). A length of 0, for one the header does not state, starts there.
    """
    finest = math.ceil(sample_rate / FINEST_RATE)
    return max(finest, math.ceil((min(duration, MAX_SECONDS) + _SLACK_SECONDS) * sample_rate / MAX_BUCKETS))


class _Buckets(BaseModel, arbitrary_types_allowed=True):
    """Each bucket's most negative sample's magnitude, its most positive sample, and its loudest channel's mean square."""

    neg: np.ndarray
    pos: np.ndarray
    power: np.ndarray


def _reduce(samples: np.ndarray, spb: int) -> _Buckets:
    """``samples`` (channels by samples, a whole number of buckets) reduced to buckets of ``spb``.

    The power is the loudest channel's, since a mean over the channels would put speech in the centre channel of a 5.1 mix
    7.8 dB too low.
    """
    buckets = samples.reshape(samples.shape[0], -1, spb)
    return _Buckets(
        neg=np.maximum(-buckets.min(axis=(0, 2)), 0.0),
        pos=np.maximum(buckets.max(axis=(0, 2)), 0.0),
        power=np.square(buckets).mean(axis=2).max(axis=0),
    )


def _halved(b: _Buckets) -> _Buckets:
    """An even number of buckets folded in pairs."""
    return _Buckets(
        neg=b.neg.reshape(-1, 2).max(axis=1),
        pos=b.pos.reshape(-1, 2).max(axis=1),
        power=b.power.reshape(-1, 2).mean(axis=1),
    )


def _joined(parts: list[_Buckets]) -> _Buckets:
    empty = np.zeros(0, dtype=np.float32)
    return _Buckets(
        neg=np.concatenate([b.neg for b in parts]) if parts else empty,
        pos=np.concatenate([b.pos for b in parts]) if parts else empty,
        power=np.concatenate([b.power for b in parts]) if parts else empty,
    )


def _levels(b: _Buckets) -> bytes:
    """The buckets as three bytes each on a decibel scale, from `FLOOR_DB` to full scale.

    On a linear scale a quiet voice (-46 dBFS) would be one step of the 255. On this one it takes a quarter of them.
    """
    with np.errstate(divide="ignore"):
        decibels = np.stack((20 * np.log10(b.neg), 20 * np.log10(b.pos), 10 * np.log10(b.power)), axis=1)
    scaled = np.round(255 * (decibels - FLOOR_DB) / -FLOOR_DB)
    return np.clip(np.nan_to_num(scaled, nan=0.0, neginf=0.0), 0, 255).astype(np.uint8).tobytes()


def duration_of(container: InputContainer, stream: AudioStream | None) -> float:
    """When the media ends on its own clock, in seconds, by its header: the container's end or the sound's, the later one."""
    from_zero = container.format.name in _STATES_ITS_END
    start = container.start_time / 1_000_000 if container.start_time is not None and not from_zero else 0.0
    whole = start + container.duration / 1_000_000 if container.duration is not None else 0.0
    if stream is None or stream.duration is None:
        return max(whole, 0.0)
    begins = float(stream.start_time * stream.time_base) if stream.start_time is not None and not from_zero else 0.0
    return max(whole, begins + float(stream.duration * stream.time_base), 0.0)


def peaks_of(source: io.RawIOBase | io.BufferedIOBase, *, check: Callable[[], None] = lambda: None) -> Peaks:
    """The waveform of the media ``source`` holds.

    A decode that reaches `MAX_READ_BYTES`, `MAX_SECONDS` or `DEADLINE_SECONDS` answers what it has, and names the bound in
    ``cut``. ``check`` is called between packets, and may raise to end the decode.

    Raises:
        av.FFmpegError: ``source`` is no media that FFmpeg opens or decodes.
        ValueError: The sound names no sample rate.
    """
    reader = BoundedReader(source, MAX_READ_BYTES)
    started = time.monotonic()
    with av.open(io.BufferedReader(reader, buffer_size=1 << 20), mode="r") as container:
        stream = container.streams.audio[0] if container.streams.audio else None
        duration = duration_of(container, stream)
        if stream is None:
            return Peaks(duration=duration, decoded=0.0, sample_rate=0, samples_per_bucket=0, audio=False, levels=b"")
        sample_rate = stream.codec_context.sample_rate or stream.rate
        if not sample_rate:
            # A guessed rate would place every bucket at a wrong time.
            raise ValueError("the sound stream names no sample rate")
        spb = _samples_per_bucket(duration, sample_rate)
        max_samples = MAX_SECONDS * sample_rate
        # Converts the sample format alone. Resampling the sound to 8 kHz mono as well took 2.1 s of a 3.6 s decode (63 minutes
        # of AAC, December 2026).
        planar = av.AudioResampler(format="fltp", layout=stream.codec_context.layout, rate=sample_rate)
        channels = stream.codec_context.layout.nb_channels or 1
        reduced: list[_Buckets] = []
        pending: list[list[np.ndarray]] = [[] for _ in range(channels)]
        count = 0
        held = 0
        taken = 0
        cut: Cut | None = None

        def reduce_pending(*, final: bool) -> None:
            """Reduce what is held to whole buckets, and at the end to a last short one.

            Where sound is left over at `MAX_BUCKETS`, the buckets made are folded in pairs and each later one spans twice the
            samples. So what is held stays bounded whatever length the header states.
            """
            nonlocal held, spb, count
            while held:
                joined = np.stack([np.concatenate(plane) for plane in pending])
                whole = min(held // spb, MAX_BUCKETS - count)
                if whole:
                    reduced.append(_reduce(joined[:, : whole * spb], spb))
                    count += whole
                rest = joined[:, whole * spb :]
                full = count == MAX_BUCKETS and rest.shape[1] > 0
                if full:
                    reduced[:] = [_halved(_joined(reduced))]
                    count //= 2
                    spb *= 2
                elif final and rest.shape[1]:
                    reduced.append(_reduce(rest, rest.shape[1]))
                    count += 1
                    rest = rest[:, :0]
                for plane, left in zip(pending, rest, strict=True):
                    plane[:] = [left] if left.size else []
                held = rest.shape[1]
                if not full:
                    return

        def hold(planes: list[np.ndarray], samples: int) -> None:
            nonlocal held, taken
            for plane, data in zip(pending, planes, strict=True):
                plane.append(data)
            held += samples
            taken += samples
            if held >= _REDUCE_SECONDS * sample_rate:
                reduce_pending(final=False)

        def keep(frames: list[av.AudioFrame]) -> None:
            for out in frames:
                samples = min(out.samples, max_samples - taken)
                if samples <= 0:
                    return
                hold([np.frombuffer(data, dtype=np.float32, count=samples) for data in out.planes], samples)

        def expired() -> bool:
            """Whether the decode is out of time; ``check`` may raise here to end it."""
            check()
            return time.monotonic() - started > DEADLINE_SECONDS

        def lead_in(first: av.AudioFrame) -> bool:
            """Hold silence from second 0 to the ``first`` frame's time, and answer whether the deadline allowed it.

            Only the first frame's time places the sound. Chromium 159 plays sound that starts 2 s in from ``currentTime`` 2, but
            plays sound stamped after a gap straight after what came before the gap, so no later frame's time is read.
            """
            if first.pts is None:
                return True
            missing = min(round(float(first.pts * stream.time_base) * sample_rate), max_samples) - taken
            while missing > 0:
                if expired():
                    return False
                samples = min(missing, _REDUCE_SECONDS * sample_rate)
                hold([np.zeros(samples, dtype=np.float32)] * channels, samples)
                missing -= samples
            return True

        stream.codec_context.thread_type = "AUTO"
        # Every stream is read, so that the checks run between a film's pictures too. Reading the sound alone took in 202 MB of a
        # 211 MB film, whose one packet of sound came last, before the first check.
        placed = False
        for n, packet in enumerate(container.demux()):
            if n % _CHECK_EVERY == 0 and expired():
                cut = "time"
                break
            if packet.stream is not stream:
                continue
            for frame in packet.decode():
                if not isinstance(frame, av.AudioFrame):
                    continue
                if not placed:
                    placed = True
                    if not lead_in(frame):
                        cut = "time"
                        break
                keep(planar.resample(frame))
            if cut is not None:
                break
            if taken >= max_samples:
                cut = "length"
                break
        else:
            keep(planar.resample(None))
            if reader.exhausted:
                cut = "bytes"
        reduce_pending(final=True)
    decoded = taken / sample_rate
    return Peaks(
        # A film's picture may outlast its sound, and a header may state too short a length.
        duration=max(duration, decoded),
        decoded=decoded,
        sample_rate=sample_rate,
        samples_per_bucket=spb,
        audio=True,
        levels=_levels(_joined(reduced)),
        cut=cut,
    )


__all__ = ["DEADLINE_SECONDS", "MAX_READ_BYTES", "MAX_SECONDS", "BoundedReader", "duration_of", "peaks_of"]
