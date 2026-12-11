#!/usr/bin/env python
"""Write the browser suite's test films (`frontend/app/e2e/films/`): every frame carries its own number in its pixels.

The labeling canvas decodes a video's frames itself (`#lib/media/video`, issue #72): these films are what its tests read
the drawn frame's number from. Each film is written by PyAV, then, where a test needs what PyAV's muxer does not write,
its MP4 boxes are rewritten here (an edit list that trims the first frames, a leading empty edit, two frames at one
time). Beside each film a JSON file says what every frame is: its number and its presentation time on the timeline a
media element plays the file on (the edit list applied), as the tests' ground truth.

The number is a row of `BITS` cells across the top of the frame, most significant first, white for 1 and black for 0,
each `CELL` pixels square on a mid-grey band, big enough to survive the encoders' quantisation at these sizes. The rest
of the frame moves (a gradient that shifts each frame), so the encoders use their predicted frames.

    uv run --frozen --only-group films python scripts/test_films.py [<dir>]

The films are not kept in git: the suite's global set-up (`frontend/app/e2e/global-setup.ts`) runs this when the stamp
it leaves (`STAMP`, a digest of this script and the lock that pins PyAV) is not the one they would be written with now,
and `dagger call app-end-to-end` writes them in a container of their own, cached by the same two files.

With ``--long <seconds> <dir>`` it writes, instead, an MP4 and a WebM of that length at 1080p, and with ``--sized <dir>``
a 1080p and a 4K MP4 of 10 s, for the readings (`film.spec.ts` with ``WORKBENCH_LONG_FILMS=<dir>``).
"""

from __future__ import annotations

import argparse
import hashlib
import io
import struct
from collections.abc import Callable
from fractions import Fraction
from pathlib import Path

import av
import numpy as np
from pydantic import BaseModel, ConfigDict


BITS = 12
CELL = 16
GAP = 4
TOP = 8
LEFT = 8
WIDTH, HEIGHT = 320, 180
AUDIO_RATE = 48_000
TONE_HZ = 1000.0
# The rows of noise a grainy film carries under its band: about 5 KB a frame.
GRAIN_ROWS = 24
ROOT = Path(__file__).resolve().parent.parent
FILMS = ROOT / "frontend" / "app" / "e2e" / "films"
# The file a directory of films names what wrote it by: the digest `made_by` gives.
STAMP = "made-by.txt"


class TruthFrame(BaseModel):
    """One frame as FFmpeg decodes it: the number its pixels carry, and its presentation time in seconds."""

    model_config = ConfigDict(frozen=True)
    number: int
    time: float


class Truth(BaseModel):
    """What a film is, beside it as ``<name>.json``: the tests' ground truth."""

    model_config = ConfigDict(frozen=True)
    note: str
    frames: list[TruthFrame]


def made_by() -> str:
    """The digest of what the films are written with: this script and the lock that pins PyAV (and FFmpeg in its wheel).
    The suite's global set-up computes the same one (`frontend/app/e2e/global-setup.ts`)."""
    digest = hashlib.sha256()
    for path in (Path(__file__).resolve(), ROOT / "uv.lock"):
        digest.update(path.read_bytes())
        digest.update(b"\0")
    return digest.hexdigest()


def picture(number: int, width: int = WIDTH, height: int = HEIGHT) -> np.ndarray:
    """Frame ``number``: a shifting gradient under a grey band holding its number as `BITS` cells."""
    x = np.arange(width, dtype=np.int32)[None, :]
    y = np.arange(height, dtype=np.int32)[:, None]
    image = np.empty((height, width, 3), np.uint8)
    image[..., 0] = ((x + number * 3) % 256).astype(np.uint8)
    image[..., 1] = ((y * 2 + number * 5) % 256).astype(np.uint8)
    image[..., 2] = ((x + y + number * 7) % 256).astype(np.uint8)
    image[0 : TOP * 2 + CELL, :] = 128
    for bit in range(BITS):
        on = (number >> (BITS - 1 - bit)) & 1
        left = LEFT + bit * (CELL + GAP)
        image[TOP : TOP + CELL, left : left + CELL] = 255 if on else 0
    return image


def stripes(number: int, width: int, height: int) -> np.ndarray:
    """Frame ``number`` with red and blue stripes two pixels wide below its band: a colour that changes at every chroma
    sample, so a chroma plane read one sample off draws another colour."""
    image = picture(number, width, height)
    x = np.arange(width)[None, :]
    red = (x // 2) % 2 == 0
    below = image[TOP * 2 + CELL :]
    below[...] = np.where(red[..., None], np.array([230, 30, 40], np.uint8), np.array([30, 60, 220], np.uint8))
    return image


def tone(seconds: float) -> np.ndarray:
    """A steady 1 kHz tone, quiet, `seconds` long: what the pitch test listens to."""
    t = np.arange(int(seconds * AUDIO_RATE)) / AUDIO_RATE
    return (0.25 * np.sin(2 * np.pi * TONE_HZ * t)).astype(np.float32)


def sound_stream(out: av.container.OutputContainer, codec: str) -> av.AudioStream:
    """A mono stream for the tone, added before any packet is written (the muxer writes its header then)."""
    sound = out.add_stream(codec, rate=AUDIO_RATE)
    if not isinstance(sound, av.AudioStream):
        raise TypeError(f"{codec} made a {type(sound).__name__}, not an audio stream")
    sound.layout = "mono"
    return sound


def write_sound(out: av.container.OutputContainer, sound: av.AudioStream, codec: str, seconds: float) -> None:
    samples = tone(seconds)
    chunk = 1024 if codec == "aac" else 960
    for start in range(0, len(samples), chunk):
        frame = av.AudioFrame.from_ndarray(samples[start : start + chunk][None, :], format="fltp", layout="mono")
        frame.sample_rate, frame.pts, frame.time_base = AUDIO_RATE, start, Fraction(1, AUDIO_RATE)
        for packet in sound.encode(frame):
            out.mux(packet)
    for packet in sound.encode(None):
        out.mux(packet)


def hevc(frames: int, fps: int) -> bytes:
    """An HEVC MP4 with AAC sound: a codec the suite's Chromium decodes neither in WebCodecs nor in `<video>` (it has no
    hardware decoder there)."""
    buffer = io.BytesIO()
    with av.open(buffer, mode="w", format="mp4") as out:
        video = out.add_stream("libx265", rate=fps)
        video.width, video.height, video.pix_fmt = WIDTH, HEIGHT, "yuv420p"
        video.codec_tag = "hvc1"
        video.options = {"preset": "ultrafast", "x265-params": "log-level=none"}
        audio = sound_stream(out, "aac")
        for i in range(frames):
            for packet in video.encode(av.VideoFrame.from_ndarray(picture(i), format="rgb24")):
                out.mux(packet)
        for packet in video.encode(None):
            out.mux(packet)
        write_sound(out, audio, "aac", frames / fps)
    return buffer.getvalue()


def h264(
    frames: int,
    fps: int,
    *,
    bframes: int,
    gop: int,
    sound: bool,
    grain: bool = False,
    size: tuple[int, int] = (WIDTH, HEIGHT),
    x264: str = "",
    keyframes: range = range(0),
) -> bytes:
    """An H.264 MP4 of ``frames`` at ``fps``, with ``bframes`` B-frames and a keyframe every ``gop``, AAC sound or none.
    FFmpeg's MP4 muxer writes the usual edit list when B-frames delay the first frame's presentation. With ``grain``,
    noise under the band makes every frame cost bytes, so the file is large enough that a jump needs a new read.
    ``x264`` is passed to the encoder as its own parameters; each frame of ``keyframes`` is made a keyframe (IDR)."""
    noise = np.random.default_rng(72)
    buffer = io.BytesIO()
    with av.open(buffer, mode="w", format="mp4") as out:
        video = out.add_stream("libx264", rate=fps)
        video.width, video.height, video.pix_fmt = size[0], size[1], "yuv420p"
        video.options = {"preset": "veryfast", "crf": "18", "bf": str(bframes), "g": str(gop), "keyint_min": str(gop), "sc_threshold": "0"}
        video.options |= {"forced-idr": "1"} | ({"x264-params": x264} if x264 else {})
        audio = sound_stream(out, "aac") if sound else None
        for i in range(frames):
            image = picture(i, *size)
            if grain:
                band = image[TOP * 2 + CELL : TOP * 2 + CELL + GRAIN_ROWS]
                band[:] = noise.integers(0, 256, band.shape, np.uint8)
            made = av.VideoFrame.from_ndarray(image, format="rgb24")
            if i in keyframes:
                made.pict_type = av.video.frame.PictureType.I
            for packet in video.encode(made):
                out.mux(packet)
        for packet in video.encode(None):
            out.mux(packet)
        if audio is not None:
            write_sound(out, audio, "aac", frames / fps)
    return buffer.getvalue()


def vp9_uneven(
    durations_ms: list[int],
    sound: bool,
    size: tuple[int, int] = (WIDTH, HEIGHT),
    paint: Callable[[int, int, int], np.ndarray] = picture,
) -> bytes:
    """A VP9 WebM whose frame ``i`` lasts ``durations_ms[i]`` milliseconds (frame times that need not be evenly spaced),
    ``size`` wide and high (VP9 takes an odd size, which H.264's 4:2:0 does not), each frame ``paint(i, *size)``."""
    buffer = io.BytesIO()
    with av.open(buffer, mode="w", format="webm") as out:
        video = out.add_stream("libvpx-vp9", rate=1000)
        video.width, video.height, video.pix_fmt = size[0], size[1], "yuv420p"
        video.codec_context.time_base = Fraction(1, 1000)
        video.options = {"deadline": "realtime", "cpu-used": "8", "crf": "20", "b": "0", "g": "60"}
        audio = sound_stream(out, "libopus") if sound else None
        at = 0
        for i, duration in enumerate(durations_ms):
            frame = av.VideoFrame.from_ndarray(paint(i, *size), format="rgb24")
            frame.pts, frame.time_base = at, Fraction(1, 1000)
            for packet in video.encode(frame):
                out.mux(packet)
            at += duration
        for packet in video.encode(None):
            out.mux(packet)
        if audio is not None:
            write_sound(out, audio, "libopus", at / 1000)
    return buffer.getvalue()


# ── MP4 boxes, as ISO/IEC 14496-12 lays them out: what the films whose edit lists PyAV does not write are made with ──

CONTAINERS = {b"moov", b"trak", b"mdia", b"minf", b"stbl", b"edts", b"dinf"}


def boxes(data: bytes, start: int, end: int) -> list[tuple[bytes, int, int]]:
    """The boxes in ``data[start:end]``: each as (type, offset, size)."""
    out = []
    at = start
    while at + 8 <= end:
        size, kind = struct.unpack(">I4s", data[at : at + 8])
        if size == 1:
            size = struct.unpack(">Q", data[at + 8 : at + 16])[0]
        out.append((kind, at, size))
        at += size
    return out


def find(data: bytes, path: list[bytes], start: int = 0, end: int | None = None) -> list[tuple[int, int]]:
    """Every box at ``path`` (a list of types from the top), as (offset, size)."""
    end = len(data) if end is None else end
    found = []
    for kind, at, size in boxes(data, start, end):
        if kind != path[0]:
            continue
        if len(path) == 1:
            found.append((at, size))
        else:
            found.extend(find(data, path[1:], at + 8, at + size))
    return found


def video_trak(data: bytes) -> tuple[int, int]:
    """The video track's `trak` box."""
    for at, size in find(data, [b"moov", b"trak"]):
        handlers = find(data, [b"mdia", b"hdlr"], at + 8, at + size)
        if handlers and data[handlers[0][0] + 16 : handlers[0][0] + 20] == b"vide":
            return at, size
    raise ValueError("no video track")


def track_timescale(data: bytes, trak: tuple[int, int]) -> int:
    at, size = trak
    (mdhd, _), *_ = find(data, [b"mdia", b"mdhd"], at + 8, at + size)
    version = data[mdhd + 8]
    return struct.unpack(">I", data[mdhd + (28 if version == 1 else 20) : mdhd + (32 if version == 1 else 24)])[0]


def movie_timescale(data: bytes) -> int:
    (mvhd, _), *_ = find(data, [b"moov", b"mvhd"])
    version = data[mvhd + 8]
    return struct.unpack(">I", data[mvhd + (28 if version == 1 else 20) : mvhd + (32 if version == 1 else 24)])[0]


def edit_list(data: bytes, trak: tuple[int, int]) -> list[tuple[int, int]]:
    """The track's edits as (segment duration in the movie's timescale, media time in the track's; -1 for an empty edit)."""
    at, size = trak
    found = find(data, [b"edts", b"elst"], at + 8, at + size)
    if not found:
        return []
    elst, _ = found[0]
    version = data[elst + 8]
    (count,) = struct.unpack(">I", data[elst + 12 : elst + 16])
    out = []
    at = elst + 16
    for _ in range(count):
        if version == 1:
            duration, media = struct.unpack(">Qq", data[at : at + 16])
            at += 16
        else:
            duration, media = struct.unpack(">Ii", data[at : at + 8])
            at += 8
        at += 4
        out.append((duration, media))
    return out


def with_edits(data: bytes, edits: list[tuple[int, int]]) -> bytes:
    """``data`` with its video track's edit list replaced by ``edits``: the `edts` box is written again and every box
    around it grows or shrinks by the difference. The `moov` must follow the `mdat` (FFmpeg's default), so no chunk
    offset moves."""
    trak = video_trak(data)
    (moov, _), *_ = find(data, [b"moov"])
    (mdat, _), *_ = find(data, [b"mdat"])
    if moov < mdat:
        raise ValueError("the moov box comes before the mdat: its chunk offsets would move")
    elst = b"".join(struct.pack(">Iii", duration, media, 0x00010000) for duration, media in edits)
    elst = struct.pack(">I4sB3sI", 16 + len(elst), b"elst", 0, b"\0\0\0", len(edits)) + elst
    edts = struct.pack(">I4s", 8 + len(elst), b"edts") + elst
    at, size = trak
    old = find(data, [b"edts"], at + 8, at + size)
    if old:
        start, length = old[0]
    else:
        start, length = find(data, [b"tkhd"], at + 8, at + size)[0]
        start, length = start + length, 0
    grown = len(edts) - length
    patched = bytearray(data[:start] + edts + data[start + length :])
    for box in (moov, at):
        (size,) = struct.unpack(">I", patched[box : box + 4])
        patched[box : box + 4] = struct.pack(">I", size + grown)
    return bytes(patched)


def stts(data: bytes, trak: tuple[int, int]) -> list[int]:
    """Each sample's decode duration in the track's timescale, from its `stts`."""
    at, size = trak
    (box, _), *_ = find(data, [b"mdia", b"minf", b"stbl", b"stts"], at + 8, at + size)
    (count,) = struct.unpack(">I", data[box + 12 : box + 16])
    out = []
    for i in range(count):
        n, delta = struct.unpack(">II", data[box + 16 + 8 * i : box + 24 + 8 * i])
        out.extend([delta] * n)
    return out


def with_stts(data: bytes, deltas: list[int]) -> bytes:
    """``data`` with its video track's `stts` written again from ``deltas`` (one a sample); sizes as `with_edits`."""
    trak = video_trak(data)
    (moov, _), *_ = find(data, [b"moov"])
    at, size = trak
    (box, length), *_ = find(data, [b"mdia", b"minf", b"stbl", b"stts"], at + 8, at + size)
    runs: list[list[int]] = []
    for delta in deltas:
        if runs and runs[-1][1] == delta:
            runs[-1][0] += 1
        else:
            runs.append([1, delta])
    body = b"".join(struct.pack(">II", n, delta) for n, delta in runs)
    new = struct.pack(">I4sB3sI", 16 + len(body), b"stts", 0, b"\0\0\0", len(runs)) + body
    grown = len(new) - length
    patched = bytearray(data[:box] + new + data[box + length :])
    parents = [moov, at]
    parents += [p for p, _ in find(data, [b"mdia"], at + 8, at + size)]
    parents += [p for p, _ in find(data, [b"mdia", b"minf"], at + 8, at + size)]
    parents += [p for p, _ in find(data, [b"mdia", b"minf", b"stbl"], at + 8, at + size)]
    for parent in parents:
        (s,) = struct.unpack(">I", patched[parent : parent + 4])
        patched[parent : parent + 4] = struct.pack(">I", s + grown)
    return bytes(patched)


def frames_of(data: bytes, fmt: str) -> list[TruthFrame]:
    """Every frame of the file's video in presentation order, read back by PyAV: its number (from its pixels' cells, as
    the tests read them) and its presentation time in seconds. PyAV applies an MP4's edit list as a browser does."""
    out = []
    with av.open(io.BytesIO(data), mode="r", format=fmt) as container:
        stream = container.streams.video[0]
        for frame in container.decode(stream):
            if frame.pts is None:
                continue
            image = frame.to_ndarray(format="rgb24")
            number = 0
            for bit in range(BITS):
                left = LEFT + bit * (CELL + GAP)
                number = number * 2 + int(image[TOP + CELL // 2, left + CELL // 2, 0] > 128)
            out.append(TruthFrame(number=number, time=float(frame.pts * frame.time_base)))
    return out


def write(target: Path, name: str, data: bytes, fmt: str, note: str, *, truth: list[TruthFrame] | None = None, read: bool = True) -> None:
    """The film and its ground truth beside it: ``truth`` where given, else what FFmpeg reads back of it, and none where
    ``read`` is off (a film FFmpeg cannot read back whole, or need not)."""
    (target / name).write_bytes(data)
    if truth is None and read:
        truth = frames_of(data, fmt)
    if truth is not None:
        (target / f"{name}.json").write_text(Truth(note=note, frames=truth).model_dump_json(indent=1) + "\n")


# ── films whose bytes break a rule on purpose ──


def video_packets(data: bytes) -> list[tuple[int, int, int, bool]]:
    """Every packet of an MP4's video in decode order: (its byte offset in the file, its size, its pts, whether the
    container marks it a keyframe)."""
    out = []
    with av.open(io.BytesIO(data), mode="r", format="mp4") as container:
        stream = container.streams.video[0]
        for packet in container.demux(stream):
            if packet.size == 0 or packet.pos is None or packet.pts is None:
                continue
            out.append((packet.pos, packet.size, packet.pts, packet.is_keyframe))
    return out


def with_filler(data: bytes, at: int, size: int) -> bytes:
    """``data`` with the sample at ``at`` (``size`` bytes, length-prefixed NAL units) replaced by one H.264 filler NAL unit
    (type 12) of the same size: the sample stays where the table says, and a decoder gives no frame for it."""
    body = size - 4
    nal = struct.pack(">I", body) + bytes([0x0C]) + b"\xff" * (body - 2) + b"\x80"
    return data[:at] + nal + data[at + size :]


def with_garbage(data: bytes, at: int, size: int) -> bytes:
    """``data`` with every NAL unit of the sample at ``at`` kept by its header and its payload replaced by noise: the
    container still calls it a keyframe, and no decoder can read it."""
    noise = np.random.default_rng(153).integers(0, 256, size, np.uint8).tobytes()
    out = bytearray(data)
    pos = at
    while pos + 5 <= at + size:
        (length,) = struct.unpack(">I", data[pos : pos + 4])
        out[pos + 5 : pos + 4 + length] = noise[: length - 1]
        pos += 4 + length
    return bytes(out)


def with_rotation(data: bytes, degrees: int) -> bytes:
    """``data`` with its video track's `tkhd` matrix turning its picture by ``degrees`` (90: a phone held upright)."""
    if degrees != 90:
        raise ValueError(f"only a quarter turn is written, not {degrees}")
    at, size = video_trak(data)
    (tkhd, _), *_ = find(data, [b"tkhd"], at + 8, at + size)
    matrix_at = tkhd + (60 if data[tkhd + 8] == 1 else 48)
    one, minus_one, w = 0x00010000, -0x00010000, 0x40000000
    matrix = struct.pack(">9i", 0, one, 0, minus_one, 0, 0, 0, 0, w)
    return data[:matrix_at] + matrix + data[matrix_at + 36 :]


def films(target: Path) -> None:
    target.mkdir(parents=True, exist_ok=True)
    (target / STAMP).unlink(missing_ok=True)
    fps = 30
    # 12 s at 30 fps, a keyframe every 60: six groups, so 300 steps cross at least three of their boundaries.
    plain = h264(360, fps, bframes=2, gop=60, sound=True)
    write(target, "bframes.mp4", plain, "mp4", "H.264 with B-frames, AAC; FFmpeg's edit list for the B-frame delay")

    trak = video_trak(plain)
    timescale = track_timescale(plain, trak)
    movie = movie_timescale(plain)
    (duration, media), *rest = edit_list(plain, trak)
    if rest or media < 0:
        raise ValueError(f"unexpected edit list {edit_list(plain, trak)}")
    frame = timescale // fps
    trim = 3
    trimmed = with_edits(plain, [(duration - trim * movie // fps, media + trim * frame)])
    write(target, "trimmed.mp4", trimmed, "mp4", f"bframes.mp4 with its edit list trimming its first {trim} frames")

    delay_seconds = Fraction(1, 2)
    delayed = with_edits(plain, [(int(delay_seconds * movie), -1), (duration, media)])
    write(target, "delayed.mp4", delayed, "mp4", "bframes.mp4 behind a leading empty edit of 0.5 s")

    # Uneven: 33, 50 and 17 ms in turn, then one of 100 ms every 20 frames.
    durations = [100 if i % 20 == 19 else (33, 50, 17)[i % 3] for i in range(240)]
    write(target, "uneven.webm", vp9_uneven(durations, sound=True), "webm", "VP9 with frame times not evenly spaced, Opus")

    # An odd size: the last chroma sample of each row and column covers one pixel, not two.
    odd = vp9_uneven([33] * 30, sound=False, size=(321, 181), paint=stripes)
    write(target, "odd.webm", odd, "webm", "VP9 321 x 181, red and blue stripes two pixels wide under the band")

    # Two frames at one time: no B-frames, so decode order is presentation order, and one sample's decode duration 0.
    still = h264(120, fps, bframes=0, gop=30, sound=True)
    deltas = stts(still, video_trak(still))
    deltas[44] = 0
    deltas[45] = deltas[45] * 2
    write(target, "same-time.mp4", with_stts(still, deltas), "mp4", "frames 44 and 45 at one time (stts delta 0)")

    write(target, "silent.mp4", h264(150, fps, bframes=2, gop=60, sound=False), "mp4", "no sound track")

    # Two edits that both play media: the second from 2 s on. mediabunny applies only the first and says so.
    two = with_edits(plain, [(movie * 2, media), (duration - movie * 2, media + 4 * timescale)])
    write(target, "two-edits.mp4", two, "mp4", "bframes.mp4 with two edits: 0-2 s, then from 4 s on")

    write(target, "hevc.mp4", hevc(60, fps), "mp4", "HEVC: no decoder for it in the suite's Chromium")

    # Large for its length: a jump far into it needs bytes the demuxer has not read yet.
    jump = h264(1200, fps, bframes=2, gop=60, sound=True, grain=True)
    write(target, "jump.mp4", jump, "mp4", "40 s of noise under the band, a keyframe every 60")

    # Open groups: x264's keyframes after the first are I-frames with a recovery point, not IDR, and the two B-frames
    # decoded after each are shown before it, predicted from the group before.
    open_gop = h264(240, fps, bframes=2, gop=30, sound=True, x264="open-gop=1:b-adapt=0")
    write(target, "open-gop.mp4", open_gop, "mp4", "H.264 open groups of 30: two leading B-frames before each keyframe")

    # A burst of keyframes: frames 60 to 99 each a group of one, between groups of 60.
    burst = h264(180, fps, bframes=2, gop=60, sound=True, keyframes=range(60, 100))
    write(target, "keyframes.mp4", burst, "mp4", "groups of 60, but frames 60 to 99 a keyframe each")

    # A frame the decoder gives nothing for: frame 100's B-frame (no B-frame is a reference) is filler.
    nonref = h264(180, fps, bframes=2, gop=60, sound=True, x264="b-pyramid=none")
    packets = sorted(video_packets(nonref), key=lambda p: p[2])
    at, size, _, _ = packets[100]
    lost = [frame for frame in frames_of(nonref, "mp4") if frame.number != 100]
    write(target, "lost-frame.mp4", with_filler(nonref, at, size), "mp4", "frame 100's sample is filler: no frame comes of it", truth=lost)

    # A film the gate takes and no decoder reads past its first group: its second keyframe is noise.
    key_at, key_size = next((at, size) for at, size, _, key in video_packets(plain)[1:] if key)
    write(target, "broken.mp4", with_garbage(plain, key_at, key_size), "mp4", "bframes.mp4 with its second keyframe noise", read=False)

    write(target, "rotated.mp4", with_rotation(h264(60, fps, bframes=2, gop=60, sound=True), 90), "mp4", "turned a quarter by its tkhd")

    # Wider than any GPU's texture side (WebGPU's default limit is 8192).
    write(target, "wide.mp4", h264(30, fps, bframes=0, gop=30, sound=True, size=(8448, 64)), "mp4", "8448 x 64", read=False)

    (target / STAMP).write_text(made_by() + "\n")


def long_films(target: Path, seconds: int) -> None:
    """A 1080p MP4 (H.264) and WebM (VP9) of ``seconds`` at 25 fps for the long-file readings: a still picture but for
    its number and a square moving across it, so hours stay small, encoded fast."""
    target.mkdir(parents=True, exist_ok=True)
    fps = 25
    encodings: tuple[tuple[str, str, str, dict[str, object]], ...] = (
        ("long.mp4", "mp4", "libx264", {"preset": "ultrafast", "crf": "30", "g": "250"}),
        ("long.webm", "webm", "libvpx-vp9", {"deadline": "realtime", "cpu-used": "8", "crf": "40", "b": "0", "g": "250", "row-mt": "1"}),
    )
    for name, fmt, codec, options in encodings:
        with av.open(str(target / name), mode="w", format=fmt) as out:
            video = out.add_stream(codec, rate=fps)
            video.width, video.height, video.pix_fmt = 1920, 1080, "yuv420p"
            video.options = options
            codec_of_sound = "aac" if fmt == "mp4" else "libopus"
            audio = sound_stream(out, codec_of_sound)
            base = np.zeros((1080, 1920, 3), np.uint8)
            for i in range(seconds * fps):
                base[0:64, :] = 128
                for bit in range(20):
                    on = (i >> (19 - bit)) & 1
                    base[16:48, 16 + bit * 40 : 48 + bit * 40] = 255 if on else 0
                base[64:, :] = 40
                left = (i * 8) % (1920 - 128)
                base[400:528, left : left + 128] = 220
                for packet in video.encode(av.VideoFrame.from_ndarray(base, format="rgb24")):
                    out.mux(packet)
            for packet in video.encode(None):
                out.mux(packet)
            write_sound(out, audio, codec_of_sound, seconds)


def sized_films(target: Path) -> None:
    """10 s at 30 fps in 1080p and 4K, B-frames, a keyframe every 60, for the ring's and the queue's readings."""
    target.mkdir(parents=True, exist_ok=True)
    for name, size in (("1080p.mp4", (1920, 1080)), ("2160p.mp4", (3840, 2160))):
        write(target, name, h264(300, 30, bframes=2, gop=60, sound=True, size=size), "mp4", f"{size[0]} x {size[1]}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("target", nargs="?", type=Path, default=FILMS, help="where the films are written")
    what = parser.add_mutually_exclusive_group()
    what.add_argument("--long", type=int, metavar="SECONDS", help="a 1080p MP4 and WebM this long, for the readings")
    what.add_argument("--sized", action="store_true", help="a 1080p and a 4K MP4 of 10 s, for the readings")
    args = parser.parse_args()
    if args.long is not None:
        long_films(args.target, args.long)
    elif args.sized:
        sized_films(args.target)
    else:
        films(args.target)


if __name__ == "__main__":
    main()
