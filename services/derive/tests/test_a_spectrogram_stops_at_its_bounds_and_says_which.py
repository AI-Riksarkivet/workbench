"""A spectrogram is built within bounds on bytes, seconds and time, and names the one that cut it short."""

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

    # The header's 700 s put the coarse level at 3, where it stays however few columns were read.
    assert (answer.cut, answer.coarse_level, answer.levels > answer.coarse_level, answer.decoded < 700.0) == (cut, 3, True, True)


def _recorded(seconds: int, said: float | None, click: float, rate: int) -> bytes:
    """``seconds`` of a 1 kHz tone with a click at ``click`` s, in Matroska whose header says it lasts ``said`` s.

    ``None`` leaves the header as it was written.
    """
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
    # Matroska's Duration, an 8-byte float in milliseconds.
    at = data.index(b"\x44\x89\x88") + 3
    return data[:at] + struct.pack(">d", said * 1_000) + data[at + 8 :]


#: The middle of base column 16,646 at 11,025 Hz, in seconds.
_CLICK = 1_847_761 / 11_025


def test_a_recording_longer_than_its_header_says_is_joined_into_the_next_level_as_its_true_length_would_be() -> None:
    # The header's 100 s are 9,933 base columns, which the base level has room for, and the 200 s there are 19,865, past the
    # 16,384 it holds. So they are joined in pairs on the way, into the columns that a build told the length makes directly.
    honest = spectrogram.coarse_of(io.BytesIO(_recorded(200, None, click=_CLICK, rate=11_025)))
    understated = spectrogram.coarse_of(io.BytesIO(_recorded(200, 100.0, click=_CLICK, rate=11_025)))

    level = np.frombuffer(understated.cells, dtype=np.uint8).reshape(-1, SPECTRUM_BANDS).astype(int)
    known = np.frombuffer(honest.cells, dtype=np.uint8).reshape(-1, SPECTRUM_BANDS).astype(int)
    assert (understated.columns, understated.coarse_level, understated.levels, understated.cut) == (19_865, 1, levels_of(19_865, 1), None)
    assert (honest.coarse_level, level.shape, int(np.abs(level - known).max()) <= 1) == (1, known.shape, True)
    assert int(level[:9_933, 50:70].sum(axis=1).argmax()) == 8_323
