"""A recording's waveform: the levels of its sound per short stretch of time, decoded once from its blob.

The waveform a labeling canvas draws an hour of sound with cannot be the sound itself: an hour of 48 kHz stereo is 1.4 GB
of samples, which the browser would have to fetch and decode whole (Web Audio's ``decodeAudioData`` takes the whole file
and answers the whole decoded buffer). So `derive` decodes it here, once, and answers only its levels: for each bucket
of ``samples_per_bucket`` samples the magnitude of its most negative sample, of its most positive sample, and its loudest channel's RMS, each in
decibels below full scale over :data:`FLOOR_DB` .. 0 and sent as one unsigned byte (0 at or below the floor, 255 at full
scale). The browser builds its coarser zoom levels from these (`#lib/media/time/waveform/peaks.ts`).

WHY DECIBELS. Sound is heard, and spoken, on a log scale: a quiet speaker at -46 dBFS is 0.5 % of full scale, which a
linear byte draws as one level of 127 and a lane as a hairline. On decibels over 60 dB it is a quarter of the lane, and
a shout is still the whole of it. 60 dB is the range a waveform editor shows by default, below which recorded room
noise sits; a byte gives it 0.24 dB a step. A log scale in decibels states its own range (the answer's ``floor_db``),
where mu-law's curve has no floor a reader can name. The RMS beside the peaks is what keeps a loud passage readable:
its peaks fill the lane, and the RMS inside them still rises and falls with the voice.

WHAT IS LIBRARY AND WHAT IS NOT. Demuxing and decoding any container and codec is FFmpeg's, through PyAV (its wheels carry
the libraries): the cell is handed to it as a file object read in ranges through the viewer's signed media door
(`derive.remote`), and decoded packet by packet, so a recording is never held whole. Converting each frame to planar float at the stream's own rate is FFmpeg's
resampler, which changes no rate: a bucket's extremes and power are taken over the decoded samples themselves, with no
resampling filter between (measured on a 63-minute AAC soundtrack: 2.1 s of a 3.6 s decode went to resampling to
8 kHz mono, and none of it is needed for an envelope). The reduction is numpy over a few seconds of frames at a time,
which is the whole of what a peaks tool (BBC's audiowaveform) computes; it is a few lines here rather than a second
binary in the image.

BOUNDS, each reported in the answer's ``cut`` when it stopped the decode: the bytes read from the blob
(:data:`MAX_READ_BYTES`), the length decoded (:data:`MAX_SECONDS`), and the time spent (:data:`DEADLINE_SECONDS`). The
answer is at most :data:`MAX_BUCKETS` buckets whatever the length or the length its header claims. The time bound and
the caller's cancellation are checked between the packets of every stream, a video's included.

THE BUCKET SIZE IS THE RECORDING'S OWN (:func:`_samples_per_bucket`): the fewest whole samples a bucket that keeps the
recording, and a second more than its header says, within :data:`MAX_BUCKETS`, and never fewer than a millisecond's
(:data:`FINEST_RATE`). So an hour at 48 kHz gets 99.8 buckets a second, ten minutes 599, and anything under six
minutes 1,000 (980 at 44.1 kHz, whose millisecond is 45 whole samples). The buckets are what a person can see of the
sound however far they zoom in: a six-second clip at 100 buckets a second would show a 20 ms region as two buckets,
and at 1,000 it is twenty.

BUCKET 0 BEGINS AT 0 ON THE MEDIA'S OWN CLOCK, the time a media element's ``currentTime`` counts, not at the stream's
first sample: a soundtrack whose first frame is stamped two seconds in is silence until then (:func:`peaks_of`'s
``lead_in`` holds what was measured, and why a later frame's stamp is not read), so a bucket's sample numbers are the
times a player plays them at.
"""

from __future__ import annotations

import io
import math
import time
from collections.abc import Buffer, Callable
from typing import Final

import av
import numpy as np
from av.audio.stream import AudioStream
from av.container import InputContainer
from pydantic import BaseModel

from workbench.derived_media import FINEST_RATE, FLOOR_DB, MAX_BUCKETS, Cut, Peaks


#: The most seconds of sound decoded.
MAX_SECONDS: Final = 4 * 3600
#: The most bytes read from the blob: a long video's picture is demuxed past too, and every byte of it is read.
MAX_READ_BYTES: Final = 2 * 1024**3
#: The longest a decode may take.
DEADLINE_SECONDS: Final = 120.0
#: How many packets are decoded between two checks of the deadline and of whether anyone still waits.
_CHECK_EVERY: Final = 64
#: How many seconds of decoded frames are reduced at once: numpy over one frame at a time costs more than the decode.
_REDUCE_SECONDS: Final = 4
#: How much longer than its header says a recording may be and keep the bucket size chosen from the header. A bucket's
#: edges are whole sample numbers, so the buckets made can only be folded in pairs: without room, a header exact to
#: the bucket (an hour at 48 kHz is 480 samples a bucket) and one frame more of sound would halve what a person can
#: see. What a header leaves out is an encoder's padding, a last frame or a rounded millisecond, well under a second.
_SLACK_SECONDS: Final = 1
#: The demuxers whose stated length is where the media ends on its own clock; every other states how long it lasts
#: from its start. Measured on PyAV 19.0.2 (libavformat 63.1) with sound starting 2 s in and lasting 3 s: Matroska and WebM state
#: 5.016 s and Ogg 5.0145 s, MP4 3.029 s.
_STATES_ITS_END: Final = frozenset({"matroska,webm", "ogg"})


class BoundedReader(io.RawIOBase):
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
    """The decoded samples one bucket spans at ``sample_rate``: the fewest that keep ``duration`` seconds and
    :data:`_SLACK_SECONDS` more within :data:`MAX_BUCKETS`, and at least a millisecond's (:data:`FINEST_RATE`; 45
    samples at 44.1 kHz, never 44); an unknown length (0) starts at the finest and is folded as it grows
    (:func:`_halved`)."""
    finest = math.ceil(sample_rate / FINEST_RATE)
    return max(finest, math.ceil((min(duration, MAX_SECONDS) + _SLACK_SECONDS) * sample_rate / MAX_BUCKETS))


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


def _halved(b: _Buckets) -> _Buckets:
    """An even number of buckets folded in pairs: each pair's peaks, and the mean of its two powers."""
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
    """The buckets on the decibel scale, three bytes each (see :class:`Peaks`)."""
    with np.errstate(divide="ignore"):
        decibels = np.stack((20 * np.log10(b.neg), 20 * np.log10(b.pos), 10 * np.log10(b.power)), axis=1)
    scaled = np.round(255 * (decibels - FLOOR_DB) / -FLOOR_DB)
    return np.clip(np.nan_to_num(scaled, nan=0.0, neginf=0.0), 0, 255).astype(np.uint8).tobytes()


def duration_of(container: InputContainer, stream: AudioStream | None) -> float:
    """Where the media ends on its own clock, in seconds: the container's end, or the sound's where that is later or
    the container names none (a film's picture can outlast its sound, and a sound its picture)."""
    from_zero = container.format.name in _STATES_ITS_END
    start = container.start_time / 1_000_000 if container.start_time is not None and not from_zero else 0.0
    whole = start + container.duration / 1_000_000 if container.duration is not None else 0.0
    if stream is None or stream.duration is None or stream.time_base is None:
        return max(whole, 0.0)
    begins = float(stream.start_time * stream.time_base) if stream.start_time is not None and not from_zero else 0.0
    return max(whole, begins + float(stream.duration * stream.time_base), 0.0)


def peaks_of(source: io.RawIOBase | io.BufferedIOBase, *, check: Callable[[], None] = lambda: None) -> Peaks:
    """The waveform levels of the media ``source`` holds.

    ``check`` is called between packets and raises to stop the decode (nobody waits for it any more); the bounds above
    stop it too, and say so in ``cut``.

    Raises:
        av.error.FFmpegError: ``source`` is no container FFmpeg can open.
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
            # A bucket's edges are sample numbers at this rate: a guessed one would place every bucket at a wrong time.
            raise ValueError("the sound stream names no sample rate")
        spb = _samples_per_bucket(duration, sample_rate)
        max_samples = MAX_SECONDS * sample_rate
        # Planar float at the stream's own rate and layout: for most decoders (AAC, Opus, MP3, Vorbis) what they already
        # give, so a format conversion at most, never a resampling filter. Each channel's plane is read as it lies.
        planar = av.AudioResampler(format="fltp", layout=stream.codec_context.layout, rate=sample_rate)
        channels = stream.codec_context.layout.nb_channels or 1
        reduced: list[_Buckets] = []
        pending: list[list[np.ndarray]] = [[] for _ in range(channels)]
        count = 0
        held = 0
        taken = 0
        cut: Cut | None = None

        def reduce_pending(*, final: bool) -> None:
            """What is held, reduced to whole buckets (and, at the end, a last short one). The buckets never pass
            :data:`MAX_BUCKETS`: when sound is left over at the bound (the header declared a shorter length, or none),
            the buckets so far are folded in pairs and a bucket spans twice the samples from there on, so its edges
            stay whole sample numbers and the memory held stays bounded whatever the header said."""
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
            """Whether the decode is out of time; raises when nobody waits for it any more."""
            check()
            return time.monotonic() - started > DEADLINE_SECONDS

        def lead_in(first: av.AudioFrame) -> bool:
            """Silence from 0 on the media's clock to where the sound's ``first`` frame says it begins; False when the
            deadline passed before it was all held.

            Bucket 0 is the media element's time 0, and only the first frame's time places the sound: measured in the
            browser suite's Chromium (159), sound whose every stream starts 2 s in is heard from ``currentTime`` 2 in
            MP4, WebM, Matroska and Ogg alike (the element starts there, it rebases nothing), and a film's soundtrack
            that starts 2 s in is heard from 2; but sound stamped after a hole (a second of it, then a frame stamped
            seconds or hours later) is heard straight after what came before it, alone or under a picture. So a later
            frame's time is not read, and a first frame stamped hours in is silence up to it, within the same bounds
            as the decode."""
            if first.pts is None or stream.time_base is None:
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
        # Every stream's packets come back, so the checks run between a video's packets too: demuxing the sound alone
        # reads the picture between two of its packets without yielding, and a file whose sound is sparse would be read
        # to `MAX_READ_BYTES` before the deadline was first asked (measured: 202 MB of a 211 MB film whose one audio
        # packet comes last). A packet of another stream is read, never decoded.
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
        # The media's own length where it is longer (a film's picture can outlast its sound), else what was decoded:
        # a header can claim any length, and the sound that was there is the length the waveform covers.
        duration=max(duration, decoded),
        decoded=decoded,
        sample_rate=sample_rate,
        samples_per_bucket=spb,
        audio=True,
        levels=_levels(_joined(reduced)),
        cut=cut,
    )


__all__ = ["DEADLINE_SECONDS", "MAX_READ_BYTES", "MAX_SECONDS", "BoundedReader", "duration_of", "peaks_of"]
