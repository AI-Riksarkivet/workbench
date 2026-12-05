"""A recording's waveform: the levels of its sound per short stretch of time, decoded once from its blob.

The waveform a labeling canvas draws an hour of sound with cannot be the sound itself: an hour of 48 kHz stereo is 1.4 GB
of samples, which the browser would have to fetch and decode whole (Web Audio's ``decodeAudioData`` takes the whole file
and answers the whole decoded buffer). So the viewer decodes it here, once, and answers only its levels: for each bucket
of ``1 / rate`` seconds the magnitude of its most negative sample, of its most positive sample, and its loudest channel's RMS, each in
decibels below full scale over :data:`FLOOR_DB` .. 0 and sent as one unsigned byte (0 at or below the floor, 255 at full
scale). The browser builds its coarser zoom levels from these (`#lib/media/time/waveform/peaks.ts`).

WHY DECIBELS. Sound is heard, and spoken, on a log scale: a quiet speaker at -46 dBFS is 0.5 % of full scale, which a
linear byte draws as one level of 127 and a lane as a hairline. On decibels over 60 dB it is a quarter of the lane, and
a shout is still the whole of it. 60 dB is the range a waveform editor shows by default, below which recorded room
noise sits; a byte gives it 0.24 dB a step. A log scale in decibels states its own range (the answer's ``floor_db``),
where mu-law's curve has no floor a reader can name. The RMS beside the peaks is what keeps a loud passage readable:
its peaks fill the lane, and the RMS inside them still rises and falls with the voice.

WHAT IS LIBRARY AND WHAT IS NOT. Demuxing and decoding any container and codec is FFmpeg's, through PyAV (its wheels carry
the libraries): the blob is handed to it as a file object, read through Lance's blob API in ranges, and decoded packet by
packet, so a recording is never held whole. Converting each frame to planar float at the stream's own rate is FFmpeg's
resampler, which changes no rate: a bucket's extremes and power are taken over the decoded samples themselves, with no
resampling filter between (measured on a 63-minute AAC soundtrack: 2.1 s of a 3.6 s decode went to resampling to
8 kHz mono, and none of it is needed for an envelope). The reduction is numpy over a few seconds of frames at a time,
which is the whole of what a peaks tool (BBC's audiowaveform) computes; it is a few lines here rather than a second
binary in the image.

BOUNDS, each reported in the answer's ``cut`` when it stopped the decode: the bytes read from the blob
(:data:`MAX_READ_BYTES`), the length decoded (:data:`MAX_SECONDS`), and the time spent (:data:`DEADLINE_SECONDS`). The
answer is at most :data:`MAX_BUCKETS` buckets whatever the length or the length its header claims: a recording longer
than :data:`MAX_BUCKETS` / :data:`FINE_RATE` seconds gets fewer buckets per second. The time bound and the caller's
cancellation are checked between the packets of every stream, a video's included.
"""

from __future__ import annotations

import io
import math
import time
from collections.abc import Buffer, Callable
from typing import Final, Literal

import av
import numpy as np
import pyarrow as pa
from av.audio.stream import AudioStream
from av.container import InputContainer
from pydantic import BaseModel

from workbench.arrow_answers import dictionary_encoded


#: Buckets per second for a recording short enough to have them all (`MAX_BUCKETS` / this = one hour).
FINE_RATE: Final = 100
#: The most buckets one answer carries: three bytes each, so at most 1.08 MB.
MAX_BUCKETS: Final = 360_000
#: The most seconds of sound decoded.
MAX_SECONDS: Final = 4 * 3600
#: The most bytes read from the blob: a long video's picture is demuxed past too, and every byte of it is read.
MAX_READ_BYTES: Final = 2 * 1024**3
#: The longest a decode may take.
DEADLINE_SECONDS: Final = 120.0
#: The bottom of the scale a level is sent on, in dBFS: a level of 0 is this or quieter, 255 is full scale.
FLOOR_DB: Final = -60.0
#: How many packets are decoded between two checks of the deadline and of whether anyone still waits.
_CHECK_EVERY: Final = 64
#: How many seconds of decoded frames are reduced at once: numpy over one frame at a time costs more than the decode.
_REDUCE_SECONDS: Final = 4


type Cut = Literal["bytes", "length", "time"]


class Peaks(BaseModel):
    """A recording's waveform levels.

    ``levels`` is unsigned bytes, three per bucket: the bucket's most negative sample's magnitude, its most
    positive sample, and its loudest channel's RMS, each ``255 * (dBFS - floor_db) / -floor_db`` clamped to 0..255,
    ``rate`` buckets per second from time 0. ``decoded`` is how many seconds the buckets cover, which falls short of
    ``duration`` only when ``cut`` says why. ``audio`` is false for a container with no sound: no buckets, and the
    duration still answered so a time axis can be drawn.
    """

    duration: float
    decoded: float
    rate: float
    audio: bool
    floor_db: float = FLOOR_DB
    levels: bytes
    cut: Cut | None = None


def peaks_table(peaks: Peaks) -> pa.Table:
    """``peaks`` as its answer: one row, the levels a ``binary`` column the browser reads as bytes, ``cut`` a closed text
    column (`docs/design/data-path.md` §5)."""
    table = pa.table(
        {
            "duration": pa.array([peaks.duration], pa.float64()),
            "decoded": pa.array([peaks.decoded], pa.float64()),
            "rate": pa.array([peaks.rate], pa.float64()),
            "audio": pa.array([peaks.audio], pa.bool_()),
            "floor_db": pa.array([peaks.floor_db], pa.float64()),
            "cut": pa.array([peaks.cut], pa.string()),
            "levels": pa.array([peaks.levels], pa.binary()),
        }
    )
    return dictionary_encoded(table, ["cut"])


class _BoundedReader(io.RawIOBase):
    """``source`` as FFmpeg reads it, ending at ``limit`` bytes read (counting every read, re-reads after a seek too)."""

    def __init__(self, source: io.RawIOBase | io.BufferedIOBase, limit: int) -> None:
        self._source = source
        self._limit = limit
        self.read_bytes = 0
        self.exhausted = False

    def readable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return True

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        return self._source.seek(offset, whence)

    def tell(self) -> int:
        return self._source.tell()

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
    """The decoded samples one bucket spans at ``sample_rate``: :data:`FINE_RATE` buckets a second, fewer when that
    would pass :data:`MAX_BUCKETS` over the recording's ``duration`` (unknown: 0)."""
    fine = max(1, round(sample_rate / FINE_RATE))
    if duration <= 0:
        return fine
    return max(fine, math.ceil(min(duration, MAX_SECONDS) * sample_rate / MAX_BUCKETS))


class _Buckets(BaseModel, arbitrary_types_allowed=True):
    """Per bucket: the most negative sample's magnitude, the most positive sample (each 0 when the bucket has none of
    that sign), and the loudest channel's mean of its squared samples."""

    neg: np.ndarray
    pos: np.ndarray
    power: np.ndarray


def _reduce(samples: np.ndarray, spb: int) -> _Buckets:
    """``samples`` (channels by samples, a whole number of buckets of ``spb``) reduced to their buckets: the peaks over
    every channel's samples, and the power of the loudest channel. A mean over the channels would put speech in the centre
    channel of a 5.1 mix 7.8 dB below what it is, and its peaks are already the loudest channel's."""
    buckets = samples.reshape(samples.shape[0], -1, spb)
    return _Buckets(
        neg=np.maximum(-buckets.min(axis=(0, 2)), 0.0),
        pos=np.maximum(buckets.max(axis=(0, 2)), 0.0),
        power=np.square(buckets).mean(axis=2).max(axis=0),
    )


def _fold(b: _Buckets) -> tuple[_Buckets, int]:
    """The buckets folded by the least whole factor that brings them within :data:`MAX_BUCKETS`, and that factor.

    The bucket size is chosen from the length the container declares, which any header can misstate; what was decoded
    is bounded by :data:`MAX_SECONDS`, so the buckets before folding are bounded too, and folding keeps the answer's
    bound whatever the header said. A last group short of the factor is a bucket of its own, as a last partial bucket
    is: its peaks are its own and its power the mean of what it holds."""
    if b.neg.size <= MAX_BUCKETS:
        return b, 1
    factor = math.ceil(b.neg.size / MAX_BUCKETS)
    pad = -b.neg.size % factor

    def grouped(values: np.ndarray, fill: float) -> np.ndarray:
        return np.concatenate((values, np.full(pad, fill, dtype=values.dtype))).reshape(-1, factor)

    return _Buckets(
        neg=grouped(b.neg, 0.0).max(axis=1),
        pos=grouped(b.pos, 0.0).max(axis=1),
        power=np.nanmean(grouped(b.power, np.nan), axis=1),
    ), factor


def _levels(b: _Buckets) -> bytes:
    """The buckets on the decibel scale, three bytes each (see :class:`Peaks`)."""
    with np.errstate(divide="ignore"):
        decibels = np.stack((20 * np.log10(b.neg), 20 * np.log10(b.pos), 10 * np.log10(b.power)), axis=1)
    scaled = np.round(255 * (decibels - FLOOR_DB) / -FLOOR_DB)
    return np.clip(np.nan_to_num(scaled, nan=0.0, neginf=0.0), 0, 255).astype(np.uint8).tobytes()


def _duration_of(container: InputContainer, stream: AudioStream | None) -> float:
    if stream is not None and stream.duration is not None and stream.time_base is not None:
        return float(stream.duration * stream.time_base)
    return container.duration / 1_000_000 if container.duration is not None else 0.0


def peaks_of(source: io.RawIOBase | io.BufferedIOBase, *, check: Callable[[], None] = lambda: None) -> Peaks:
    """The waveform levels of the media ``source`` holds.

    ``check`` is called between packets and raises to stop the decode (nobody waits for it any more); the bounds above
    stop it too, and say so in ``cut``.

    Raises:
        av.error.FFmpegError: ``source`` is no container FFmpeg can open.
    """
    reader = _BoundedReader(source, MAX_READ_BYTES)
    started = time.monotonic()
    with av.open(io.BufferedReader(reader, buffer_size=1 << 20), mode="r") as container:
        stream = container.streams.audio[0] if container.streams.audio else None
        duration = _duration_of(container, stream)
        if stream is None:
            return Peaks(duration=duration, decoded=0.0, rate=float(FINE_RATE), audio=False, levels=b"")
        sample_rate = stream.codec_context.sample_rate or stream.rate or 48_000
        spb = _samples_per_bucket(duration, sample_rate)
        max_samples = MAX_SECONDS * sample_rate
        # Planar float at the stream's own rate and layout: for most decoders (AAC, Opus, MP3, Vorbis) what they already
        # give, so a format conversion at most, never a resampling filter. Each channel's plane is read as it lies.
        planar = av.AudioResampler(format="fltp", layout=stream.codec_context.layout, rate=sample_rate)
        channels = stream.codec_context.layout.nb_channels or 1
        reduced: list[_Buckets] = []
        pending: list[list[np.ndarray]] = [[] for _ in range(channels)]
        held = 0
        taken = 0
        cut: Cut | None = None

        def reduce_pending(*, final: bool) -> None:
            nonlocal held
            if held == 0:
                return
            joined = np.stack([np.concatenate(plane) for plane in pending])
            whole = held // spb
            if whole:
                reduced.append(_reduce(joined[:, : whole * spb], spb))
            rest = joined[:, whole * spb :]
            if final and rest.shape[1]:
                reduced.append(_reduce(rest, rest.shape[1]))
                rest = rest[:, :0]
            for plane, left in zip(pending, rest, strict=True):
                plane[:] = [left] if left.size else []
            held = rest.shape[1]

        def keep(frames: list[av.AudioFrame]) -> None:
            nonlocal held, taken
            for out in frames:
                for plane, data in zip(pending, out.planes, strict=True):
                    plane.append(np.frombuffer(data, dtype=np.float32, count=out.samples))
                held += out.samples
                taken += out.samples
            if held >= _REDUCE_SECONDS * sample_rate:
                reduce_pending(final=False)

        stream.codec_context.thread_type = "AUTO"
        # Every stream's packets come back, so the checks run between a video's packets too: demuxing the sound alone
        # reads the picture between two of its packets without yielding, and a file whose sound is sparse would be read
        # to `MAX_READ_BYTES` before the deadline was first asked (measured: 202 MB of a 211 MB film whose one audio
        # packet comes last). A packet of another stream is read, never decoded.
        for n, packet in enumerate(container.demux()):
            if n % _CHECK_EVERY == 0:
                check()
                if time.monotonic() - started > DEADLINE_SECONDS:
                    cut = "time"
                    break
            if packet.stream is not stream:
                continue
            for frame in packet.decode():
                if isinstance(frame, av.AudioFrame):
                    keep(planar.resample(frame))
            if taken >= max_samples:
                cut = "length"
                break
        else:
            keep(planar.resample(None))
            if reader.exhausted:
                cut = "bytes"
        reduce_pending(final=True)
    empty = np.zeros(0, dtype=np.float32)
    joined = _Buckets(
        neg=np.concatenate([b.neg for b in reduced]) if reduced else empty,
        pos=np.concatenate([b.pos for b in reduced]) if reduced else empty,
        power=np.concatenate([b.power for b in reduced]) if reduced else empty,
    )
    folded, fold = _fold(joined)
    decoded = min(taken, max_samples) / sample_rate
    return Peaks(
        # The container's own length where it is longer (a film's picture can outlast its sound), else what was decoded:
        # a header can claim any length, and the sound that was there is the length the waveform covers.
        duration=max(duration, decoded),
        decoded=decoded,
        rate=sample_rate / (spb * fold),
        audio=True,
        levels=_levels(folded),
        cut=cut,
    )


__all__ = ["DEADLINE_SECONDS", "FINE_RATE", "FLOOR_DB", "MAX_BUCKETS", "MAX_READ_BYTES", "MAX_SECONDS", "Peaks", "peaks_of"]
