"""A recording's spectrogram shows a tone in its band and a click in its column, a sound in one channel at full strength,
and a finer tile is the same picture as the coarse level above it.

Driven through the real viewer and `derive` on their own sockets (`tests.derive_service`) over a real documents table on
the ``dir`` catalog, at the viewer's doors: ``.../spectrogram`` answers the plan and ``.../spectrogram/{level}/{tile}``
a tile, built by `derive` from a link signed for the one cell (ADR 0043). The recordings are generated tones: twenty
seconds of a 1 kHz tone at 16 kHz with a click at 10.0 s; the same tone in the left channel of two; a film with no sound;
eleven and a half minutes of a tone changing pitch each second, long enough that its base level is built a tile at a
time; and five seconds of the tone in stereo at 192 kHz, whose transform holds more than a decode may map unless it is
taken a few columns at a time. `derive` reads through a gate in front of the viewer's media door (`tests.media_door_gate`), so a test sees when a
build reads and can hold it reading.
"""

from __future__ import annotations

import io
import math
import threading
import wave
from collections.abc import Iterator
from pathlib import Path

import av
import httpx
import numpy as np
import pyarrow as pa
import pytest
from lance import blob_array, blob_field
from pydantic import BaseModel, ConfigDict

from tests.arrow_answer import read_table
from tests.derive_service import viewer_and_derive
from tests.identity import ServiceAccountIssuer
from tests.loopback import listening, served
from tests.media_catalog import lakehouse_dir, write_table
from tests.media_door_gate import MediaDoorGate
from tests.openbao import WorkbenchStore
from workbench.arrow_answers import CLOSED_TEXT


_DOCS = "/api/datasets/lake~wh$sound/documents"
_RATE = 16_000
#: The long recording: 690 s at 8 kHz is 69,000 base columns, past the 16,384 a coarse level holds, so its coarse level
#: is the third and its levels 0 to 2 are built a tile at a time.
_LONG_SECONDS, _LONG_RATE = 690, 8_000
#: A studio master's rate: 1,920 samples a base column, an FFT of 8,192.
_HIGH_RATE = 192_000


def _mel(hz: float) -> float:
    return 2595 * math.log10(1 + hz / 700)


def _band_of(hz: float, high: float) -> int:
    """The band whose centre is nearest ``hz``: band ``b`` is centred at mel point ``b + 1`` of 98 from 0 to ``high``."""
    return round(_mel(hz) / _mel(high) * 97) - 1


def _wav(channels: list[np.ndarray], rate: int) -> bytes:
    samples = np.round(np.stack(channels, axis=1) * 32_767).astype("<i2")
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as out:
        out.setnchannels(len(channels))
        out.setsampwidth(2)
        out.setframerate(rate)
        out.writeframes(samples.tobytes())
    return buffer.getvalue()


def _tone(seconds: float, rate: int, hz: float = 1_000.0) -> np.ndarray:
    return 0.5 * np.sin(2 * np.pi * hz * np.arange(int(seconds * rate)) / rate)


def _tone_and_click() -> bytes:
    """Twenty seconds of a 1 kHz tone at −6 dBFS, and a click of one sample at 10.0 s."""
    sound = _tone(20, _RATE)
    sound[10 * _RATE] = 0.99
    return _wav([sound], _RATE)


def _stepping() -> bytes:
    """A tone whose pitch steps each second through seven pitches, so every second's columns differ from the last's."""
    t = np.arange(_LONG_SECONDS * _LONG_RATE) / _LONG_RATE
    pitch = 300.0 + 400.0 * (np.floor(t) % 7)
    return _wav([0.5 * np.sin(2 * np.pi * np.cumsum(pitch) / _LONG_RATE)], _LONG_RATE)


def _silent_film() -> bytes:
    """A second of pictures and no sound."""
    out = io.BytesIO()
    with av.open(out, mode="w", format="matroska") as container:
        video = container.add_stream("ffv1", rate=25)
        video.width, video.height, video.pix_fmt = 64, 48, "yuv420p"
        for i in range(25):
            frame = av.VideoFrame.from_ndarray(np.zeros((48, 64, 3), dtype=np.uint8), format="rgb24").reformat(format="yuv420p")
            frame.pts = i
            for packet in video.encode(frame):
                container.mux(packet)
        for packet in video.encode(None):
            container.mux(packet)
    return out.getvalue()


class _Served(BaseModel):
    model_config = ConfigDict(arbitrary_types_allowed=True)

    viewer: httpx.Client
    gate: MediaDoorGate


@pytest.fixture
def served_pair(tmp_path: Path, secret_store: WorkbenchStore, cluster: ServiceAccountIssuer) -> Iterator[_Served]:
    catalog = tmp_path / "catalog"
    media = {
        "click": _tone_and_click(),
        "mono": _wav([_tone(2, _RATE)], _RATE),
        "left": _wav([_tone(2, _RATE), np.zeros(2 * _RATE)], _RATE),
        "film": _silent_film(),
        "long": _stepping(),
        "hires": _wav([_tone(5, _HIGH_RATE), _tone(5, _HIGH_RATE)], _HIGH_RATE),
    }
    schema = pa.schema([pa.field("doc_id", pa.string()), blob_field("media"), pa.field("mime", pa.string())])
    docs = pa.table({"doc_id": list(media), "media": blob_array(list(media.values())), "mime": ["audio/wav"] * len(media)}, schema=schema)
    descriptor = {"identity": {"key_fields": ["doc_id"]}, "document": {"table": "docs", "media_blob": "media", "kind": "audio", "mime": "mime"}}
    write_table(catalog, ["wh", "sound", "docs"], docs, descriptor=descriptor)
    gate = MediaDoorGate()
    with listening() as sock, served(gate.app, sock) as gate_url:
        # One decode at a time, so a build held at the gate holds `derive`'s only slot.
        derive_env = {"DERIVE_MEDIA_URL": gate_url, "DERIVE_DECODES": "1"}
        with viewer_and_derive({**lakehouse_dir(catalog), **secret_store.viewer(tmp_path)}, cluster, tmp_path, derive_env) as pair:
            gate.target = f"{str(pair.viewer.base_url).rstrip('/')}/api/signed-media"
            yield _Served(viewer=pair.viewer, gate=gate)


def _cells(tile: dict[str, object]) -> np.ndarray:
    data = tile["cells"]
    assert isinstance(data, bytes)
    return np.frombuffer(data, dtype=np.uint8).reshape(-1, 96)


def test_a_tone_is_bright_in_its_band_and_a_click_in_its_column(served_pair: _Served) -> None:
    viewer = served_pair.viewer

    answered = read_table(viewer.get(f"{_DOCS}/click/spectrogram"))
    [plan] = answered.to_pylist()
    [tile] = read_table(viewer.get(f"{_DOCS}/click/spectrogram/0/0")).to_pylist()

    # A base column is 160 samples at 16 kHz, a hundredth of a second: twenty seconds are 2,000, one level, coarse.
    assert {k: plan[k] for k in ("sample_rate", "samples_per_column", "bands", "high_hz", "columns", "levels", "coarse_level", "audio", "cut")} == {
        "sample_rate": 16_000,
        "samples_per_column": 160,
        "bands": 96,
        "high_hz": 8_000.0,
        "columns": 2_000,
        "levels": 1,
        "coarse_level": 0,
        "audio": True,
        "cut": None,
    }
    assert answered.schema.field("cut").type == CLOSED_TEXT
    cells = _cells(tile)
    assert (tile["level"], tile["tile"], tile["columns"], cells.shape) == (0, 0, 2_000, (2_000, 96))
    # The tone, at −6 dBFS, is its band's: 1 kHz lies in band 33, whose cells read about −6 dB on the scale from −100
    # to 0 (a cell of 240), where eight bands (some 350 Hz) away the window's leakage is more than 40 dB down.
    middle = cells[500].astype(int)
    assert (int(middle.argmax()), _band_of(1_000, 8_000), middle[33] >= 235, middle[33] - max(middle[25], middle[41]) > 102) == (33, 33, True, True)
    # The click at 10.0 s, sample 160,000, is the edge between columns 999 and 1,000: brightest there in a band the tone
    # does not reach, and nothing past a column beyond them.
    high = cells[:, 90].astype(int)
    brightest = np.flatnonzero(high == high.max()).tolist()
    assert (brightest, high[996], high[1003]) == ([999, 1_000], 0, 0)


def test_a_tone_in_one_of_two_channels_is_as_bright_as_the_same_tone_alone(served_pair: _Served) -> None:
    viewer = served_pair.viewer

    left = _cells(read_table(viewer.get(f"{_DOCS}/left/spectrogram/0/0")).to_pylist()[0])
    mono = _cells(read_table(viewer.get(f"{_DOCS}/mono/spectrogram/0/0")).to_pylist()[0])

    # The loudest channel's power, never a mean over the two, which would put the tone 3 dB down (eight cells).
    assert (int(left[100, 33]), np.array_equal(left, mono)) == (int(mono[100, 33]), True)


def test_media_with_no_sound_answers_a_plan_without_sound_and_no_tiles(served_pair: _Served) -> None:
    viewer = served_pair.viewer

    [plan] = read_table(viewer.get(f"{_DOCS}/film/spectrogram")).to_pylist()
    tile = viewer.get(f"{_DOCS}/film/spectrogram/0/0")

    assert (plan["audio"], plan["levels"], plan["columns"], plan["duration"]) == (False, 0, 0, 1.0)
    assert (tile.status_code, tile.json()["detail"]) == (404, "the media has no sound, so its spectrogram has no tiles")


def test_a_finer_tile_is_built_for_its_stretch_alone_and_joins_into_the_coarse_level_above_it(served_pair: _Served) -> None:
    viewer, gate = served_pair.viewer, served_pair.gate
    [plan] = read_table(viewer.get(f"{_DOCS}/long/spectrogram")).to_pylist()
    whole_read = gate.reads

    coarse = _cells(read_table(viewer.get(f"{_DOCS}/long/spectrogram/3/0")).to_pylist()[0])
    after_coarse = gate.reads
    fine = _cells(read_table(viewer.get(f"{_DOCS}/long/spectrogram/2/1")).to_pylist()[0])
    fine_read = gate.reads - after_coarse

    assert (plan["columns"], plan["levels"], plan["coarse_level"]) == (69_000, 6, 3)
    # A coarse tile is cut from the kept build: no read of the media. A finer one reads its own stretch: a few ranges,
    # fewer than half what the whole recording took.
    assert (after_coarse == whole_read, 0 < fine_read < whole_read / 2) == (True, True), (whole_read, fine_read)
    # Level 2's tile 1 is its columns 4,096 to 8,191, which level 3's tile 0 joins in pairs as its columns 2,048 to
    # 4,095: the mean power of each pair is the coarse column, to within the rounding of the bytes (a cell is 0.39 dB).
    power = 10 ** (fine.astype(float) * 100 / 255 / 10)
    joined = 255 * np.log10(power.reshape(-1, 2, 96).mean(axis=1)) * 10 / 100
    assert np.abs(joined - coarse[2_048:].astype(float)).max() <= 1.5


def test_a_cold_build_past_derives_decode_slots_is_refused_with_retry_after_and_a_kept_one_is_not_rebuilt(served_pair: _Served) -> None:
    viewer, gate = served_pair.viewer, served_pair.gate
    gate.close()
    held: list[httpx.Response] = []
    first = threading.Thread(target=lambda: held.append(viewer.get(f"{_DOCS}/mono/spectrogram")))
    first.start()
    assert gate.reading.wait(30)

    refused = viewer.get(f"{_DOCS}/left/spectrogram")
    gate.open()
    first.join(60)
    reads = gate.reads
    again = viewer.get(f"{_DOCS}/mono/spectrogram")

    assert (refused.status_code, refused.headers["retry-after"]) == (503, "5")
    assert (held[0].status_code, again.status_code, gate.reads == reads) == (200, 200, True)


def test_a_recording_at_a_high_sample_rate_is_transformed_within_a_decodes_memory(served_pair: _Served) -> None:
    viewer = served_pair.viewer

    answered = viewer.get(f"{_DOCS}/hires/spectrogram")
    [plan] = read_table(answered).to_pylist()
    [tile] = read_table(viewer.get(f"{_DOCS}/hires/spectrogram/0/0")).to_pylist()

    assert (plan["columns"], plan["high_hz"], plan["cut"]) == (500, 96_000.0, None)
    assert int(_cells(tile)[250].argmax()) == _band_of(1_000, 96_000)
