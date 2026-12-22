"""A tile decoded from a seek holds the columns that a read of the whole recording puts there, in each container.

After a seek a frame is placed by its stamp. Matroska and WebM stamp to the millisecond, so a frame may lie half a
millisecond off, a twentieth of a column: a cell may round a few steps apart, and the tile may hold one column more at
the recording's end.
"""

from __future__ import annotations

import io
from fractions import Fraction

import av
import numpy as np
import pytest
from av.audio.stream import AudioStream

from derive.spectrogram import coarse_of, tile_of
from workbench.derived_media import SPECTRUM_BANDS, TILE_COLUMNS


_SECONDS = 120
#: The base column whose middle the click is in, so that rounding a frame's place never moves it out.
_CLICK_COLUMN = 10_000


def _recording(container: str, codec: str, rate: int) -> bytes:
    """Two minutes of a 1 kHz tone with a click in base column `_CLICK_COLUMN`, as ``codec`` in ``container``."""
    sound = 0.3 * np.sin(2 * np.pi * 1_000 * np.arange(_SECONDS * rate) / rate)
    sound[_CLICK_COLUMN * rate // 100 + rate // 200] = 0.99
    out = io.BytesIO()
    with av.open(out, mode="w", format=container) as written:
        stream = written.add_stream(codec, rate=rate, layout="mono")
        assert isinstance(stream, AudioStream)
        step = stream.codec_context.frame_size or 1_024
        to_codec = av.AudioResampler(format=stream.codec_context.format, layout="mono", rate=rate)
        for at in range(0, len(sound), step):
            frame = av.AudioFrame.from_ndarray(sound[None, at : at + step].astype(np.float32), format="flt", layout="mono")
            frame.rate, frame.time_base, frame.pts = rate, Fraction(1, rate), at
            for converted in to_codec.resample(frame):
                converted.pts, converted.time_base = frame.pts, frame.time_base
                for packet in stream.encode(converted):
                    written.mux(packet)
        for packet in stream.encode(None):
            written.mux(packet)
    return out.getvalue()


def _clicked(cells: np.ndarray) -> int:
    """The column the click is loudest in, read over bands the tone leaves dark and a lossy codec keeps."""
    return int(cells[:, 50:70].astype(int).sum(axis=1).argmax())


@pytest.mark.parametrize(
    ("container", "codec", "rate"),
    [
        pytest.param("matroska", "flac", 16_000, id="flac-in-matroska"),
        pytest.param("matroska", "pcm_s16le", 16_000, id="pcm-in-matroska"),
        pytest.param("webm", "libopus", 48_000, id="opus-in-webm"),
        pytest.param("mp3", "libmp3lame", 16_000, id="mp3"),
    ],
)
def test_a_tile_past_a_seek_holds_the_columns_the_whole_read_puts_there(container: str, codec: str, rate: int) -> None:
    media = _recording(container, codec, rate)

    coarse = coarse_of(io.BytesIO(media))
    tile = tile_of(io.BytesIO(media), 0, 2)

    assert coarse.coarse_level == 0
    whole = np.frombuffer(coarse.cells, dtype=np.uint8)[: coarse.columns * SPECTRUM_BANDS].reshape(-1, SPECTRUM_BANDS)
    stretch = whole[2 * TILE_COLUMNS : 3 * TILE_COLUMNS].astype(int)
    cells = np.frombuffer(tile.cells, dtype=np.uint8).reshape(-1, SPECTRUM_BANDS).astype(int)
    # An MP3 encoder's delay moves the click by 7 columns, in both alike.
    clicked = _clicked(cells) + 2 * TILE_COLUMNS
    assert (abs(tile.columns - len(stretch)) <= 1, clicked, clicked - _CLICK_COLUMN in range(8)) == (True, _clicked(stretch) + 2 * TILE_COLUMNS, True)
    shared = min(len(cells), len(stretch))
    assert np.percentile(np.abs(cells[:shared] - stretch[:shared]), 99) <= 6
