"""A finer tile, decoded from a seek into the middle of a recording, holds the columns the whole recording's read puts
there, in every container a recording comes in.

`derive.spectrogram.tile_of` reads only the stretch a tile covers: it seeks to just before it, and places the first
frame it decodes by that frame's own time. The containers differ in what a seek lands on and how a frame is stamped
(FLAC and PCM in Matroska stamp each block in milliseconds, Opus in WebM carries a pre-skip, MP3 its encoder's delay),
so each is written here by PyAV: two minutes of a 1 kHz tone with a click in the middle of base column 10,000 (100.005
s), which lies in tile 2 of the base level (columns 8,192 to 12,287), past a seek. The tile's columns are the coarse
build's own (two minutes are coarse at the base level), and the click is in the same column of each. Matroska and WebM
stamp a frame to the millisecond, so a frame placed by its stamp after a seek may lie up to half a millisecond from where
the whole read put it, a twentieth of a column: a cell may round a few steps apart, and the tile may hold one column more
at the recording's end.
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
#: The click's base column: its sample lies in that column's middle, so no rounding of a frame's place moves it.
_CLICK_COLUMN = 10_000


def _recording(container: str, codec: str, rate: int) -> bytes:
    """Two minutes of a 1 kHz tone at −10 dBFS and a click of one sample in base column 10,000's middle, as ``codec``
    in ``container``."""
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
    # The click in the same column of both (column 10,000; an MP3 encoder's delay moves it in both alike, by 7), and
    # nearly every cell a few steps apart at most.
    clicked = _clicked(cells) + 2 * TILE_COLUMNS
    assert (abs(tile.columns - len(stretch)) <= 1, clicked, clicked - _CLICK_COLUMN in range(8)) == (True, _clicked(stretch) + 2 * TILE_COLUMNS, True)
    shared = min(len(cells), len(stretch))
    assert np.percentile(np.abs(cells[:shared] - stretch[:shared]), 99) <= 6
