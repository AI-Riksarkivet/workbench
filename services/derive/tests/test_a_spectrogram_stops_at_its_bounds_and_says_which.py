"""A spectrogram's build is bounded as the waveform's is, and an answer cut short says which bound stopped it.

`derive.spectrogram` reads a cell as FFmpeg streams it; what a build may read (bytes), decode (seconds) and spend (time)
is bounded, and the coarse build and a finer tile each name the bound that cut them, so the strip can say the picture is
partial. Each case lowers the bytes or the seconds below a three-second WAV (the deadline is lowered under a finer tile and
the long recording); and each lowers one below a recording long enough that its header names a
coarse level past the base (700 s at 8 kHz, 70,000 base columns, past the 16,384 a coarse level holds), whose build cut
early decodes fewer columns than that level needs and still answers what it read. A recording longer than its header
says keeps its coarse level within its bound all the same: its columns are joined in pairs as they pass it.
"""

from __future__ import annotations

import io
import struct
import wave
from fractions import Fraction

import av
import numpy as np
import pytest
from av.audio.stream import AudioStream

from derive import spectrogram
from workbench.derived_media import SPECTRUM_BANDS, levels_of


def _wav(seconds: float, rate: int = 16_000) -> io.BytesIO:
    tone = np.round(16_000 * np.sin(2 * np.pi * 220 * np.arange(int(seconds * rate)) / rate)).astype("<i2")
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(rate)
        out.writeframes(tone.tobytes())
    buffer.seek(0)
    return buffer


@pytest.mark.parametrize(
    ("bound", "value", "cut"),
    [
        pytest.param("MAX_READ_BYTES", 32_044, "bytes", id="bytes-read"),
        pytest.param("MAX_SECONDS", 1, "length", id="seconds-decoded"),
    ],
)
def test_a_coarse_build_cut_by_a_bound_covers_less_and_names_the_bound(monkeypatch: pytest.MonkeyPatch, bound: str, value: float, cut: str) -> None:
    monkeypatch.setattr(spectrogram, bound, value)

    answer = spectrogram.coarse_of(_wav(3.0))

    assert (answer.duration, answer.cut, answer.decoded < 3.0, answer.columns < 300) == (3.0, cut, True, True)


def test_a_tile_cut_by_its_deadline_holds_fewer_columns_and_says_so(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(spectrogram, "DEADLINE_SECONDS", -1.0)

    tile = spectrogram.tile_of(_wav(3.0), 0, 0)

    assert (tile.cut, tile.columns) == ("time", 0)


@pytest.mark.parametrize(
    ("bound", "value", "cut"),
    [
        pytest.param("MAX_READ_BYTES", 1024**2, "bytes", id="bytes-read"),
        pytest.param("DEADLINE_SECONDS", -1.0, "time", id="time-spent"),
    ],
)
def test_a_long_recording_cut_early_answers_its_coarse_level_and_the_levels_above_it(
    monkeypatch: pytest.MonkeyPatch, bound: str, value: float, cut: str
) -> None:
    monkeypatch.setattr(spectrogram, bound, value)

    answer = spectrogram.coarse_of(_wav(700.0, 8_000))

    # The coarse level the header asked for is kept, and the levels run on past it however few columns were read; the
    # answer is a valid spectrogram (`workbench.derived_media.Spectrogram` validates it as it is made).
    assert (answer.cut, answer.coarse_level, answer.levels > answer.coarse_level, answer.decoded < 700.0) == (cut, 3, True, True)


def _recorded(seconds: int, said: float | None, click: float, rate: int) -> bytes:
    """``seconds`` of a 1 kHz tone with a click at ``click`` s as PCM in Matroska, under a header saying ``said`` s
    (``None``: as written)."""
    sound = 0.3 * np.sin(2 * np.pi * 1_000 * np.arange(seconds * rate) / rate)
    sound[round(click * rate)] = 0.99
    out = io.BytesIO()
    with av.open(out, mode="w", format="matroska") as written:
        stream = written.add_stream("pcm_s16le", rate=rate, layout="mono")
        assert isinstance(stream, AudioStream)
        to_codec = av.AudioResampler(format=stream.codec_context.format, layout="mono", rate=rate)
        for at in range(0, len(sound), 4_000):
            frame = av.AudioFrame.from_ndarray(sound[None, at : at + 4_000].astype(np.float32), format="flt", layout="mono")
            frame.rate, frame.time_base, frame.pts = rate, Fraction(1, rate), at
            for converted in to_codec.resample(frame):
                converted.pts, converted.time_base = frame.pts, frame.time_base
                for packet in stream.encode(converted):
                    written.mux(packet)
        for packet in stream.encode(None):
            written.mux(packet)
    data = out.getvalue()
    if said is None:
        return data
    # Matroska's Segment Info Duration, in milliseconds, an 8-byte float.
    at = data.index(b"\x44\x89\x88") + 3
    return data[:at] + struct.pack(">d", said * 1_000) + data[at + 8 :]


#: The click's time: base column 16,646's middle sample at 11,025 Hz.
_CLICK = 1_847_761 / 11_025


def test_a_recording_longer_than_its_header_says_is_joined_into_the_next_level_as_its_true_length_would_be() -> None:
    # 200 s at 11,025 Hz (111 samples a base column) under a header saying 100: the header's 9,933 base columns are
    # coarse at the base level, the 19,865 read are not, so once 16,384 are made they are joined in pairs (an odd one
    # left waiting for its pair) and every later column is two base columns long: the same columns as a build that knew
    # the length from the start, which builds level 1 directly. The click is in base column 16,646 (1,847,761 / 111),
    # the one left waiting for its pair when they are joined.
    honest = spectrogram.coarse_of(io.BytesIO(_recorded(200, None, click=_CLICK, rate=11_025)))
    understated = spectrogram.coarse_of(io.BytesIO(_recorded(200, 100.0, click=_CLICK, rate=11_025)))

    level = np.frombuffer(understated.cells, dtype=np.uint8).reshape(-1, SPECTRUM_BANDS).astype(int)
    known = np.frombuffer(honest.cells, dtype=np.uint8).reshape(-1, SPECTRUM_BANDS).astype(int)
    assert (understated.columns, understated.coarse_level, understated.levels, understated.cut) == (19_865, 1, levels_of(19_865, 1), None)
    assert (honest.coarse_level, level.shape, int(np.abs(level - known).max()) <= 1) == (1, known.shape, True)
    assert int(level[:9_933, 50:70].sum(axis=1).argmax()) == 8_323
