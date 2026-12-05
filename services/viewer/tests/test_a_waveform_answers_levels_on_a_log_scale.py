"""A recording's waveform is answered as levels on a decibel scale, so quiet sound is as plain to see as loud sound.

Driven through the real viewer app over a real documents table on the ``dir`` catalog: a three-second stereo WAV holding a
second of silence, a second of a quiet tone and a second of a loud one, each in its left channel alone (as speech is in
one channel of a broadcast's), is asked for its waveform at the ``/peaks`` door. Each bucket's levels (its negative
peak, its positive peak and its RMS, each its loudest channel's) come back as bytes over the answer's stated range of
dBFS, so the quiet second stands well clear of the floor and of the loud one, silence is the floor, and the silent right
channel does not pull the RMS down.
"""

import io
import math
import struct
import wave
from collections.abc import Iterator
from pathlib import Path

import pyarrow as pa
import pytest
from fastapi.testclient import TestClient
from lance import blob_array, blob_field

from tests.arrow_answer import read_table
from tests.media_catalog import lakehouse_dir, write_table
from tests.openbao import WorkbenchStore
from viewer.core.config import ViewerSettings, get_viewer_settings
from viewer.main import create_viewer_app


_RATE = 8_000
#: 200 Hz at 8 kHz: every 40th sample is a crest, so a bucket's peak is the tone's amplitude and its RMS the amplitude
#: over the square root of two.
_TONE_HZ = 200
#: A quiet tone at −40 dBFS and a loud one at −6 dBFS, as 16-bit amplitudes.
_QUIET, _LOUD = 327, 16_383


def _recording() -> bytes:
    """A second of silence, a second of the quiet tone, then a second of the loud one, on the left; the right is silent."""
    left = [0] * _RATE
    for amplitude in (_QUIET, _LOUD):
        left += [round(amplitude * math.sin(2 * math.pi * _TONE_HZ * i / _RATE)) for i in range(_RATE)]
    samples = [sample for pair in zip(left, [0] * len(left), strict=True) for sample in pair]
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as out:
        out.setnchannels(2)
        out.setsampwidth(2)
        out.setframerate(_RATE)
        out.writeframes(struct.pack(f"<{len(samples)}h", *samples))
    return buffer.getvalue()


@pytest.fixture
def client(tmp_path: Path, secret_store: WorkbenchStore) -> Iterator[TestClient]:
    catalog = tmp_path / "catalog"
    schema = pa.schema([pa.field("doc_id", pa.string()), blob_field("media"), pa.field("mime", pa.string())])
    docs = pa.table({"doc_id": ["tones"], "media": blob_array([_recording()]), "mime": ["audio/wav"]}, schema=schema)
    descriptor = {"identity": {"key_fields": ["doc_id"]}, "document": {"table": "docs", "media_blob": "media", "kind": "audio", "mime": "mime"}}
    write_table(catalog, ["wh", "sound", "docs"], docs, descriptor=descriptor)
    settings = ViewerSettings.model_validate({**lakehouse_dir(catalog), **secret_store.viewer(tmp_path)})
    app = create_viewer_app(settings)
    app.dependency_overrides[get_viewer_settings] = lambda: settings
    with TestClient(app) as test_client:
        yield test_client


def test_a_quiet_and_a_loud_tone_stand_apart_on_the_decibel_scale_and_silence_is_its_floor(client: TestClient) -> None:
    answered = read_table(client.get("/api/datasets/lake~wh$sound/documents/tones/peaks"))
    [answer] = answered.to_pylist()

    # The levels are an Arrow column of bytes, three a bucket: nothing to decode on the way to the strip.
    packed = answer["levels"]
    assert answered.schema.field("levels").type == pa.binary()
    buckets = [tuple(packed[i : i + 3]) for i in range(0, len(packed), 3)]
    # The middle bucket of each second. A level is 255 × (dBFS + 60) / 60: the quiet tone's peaks at −40.0 dBFS are 85
    # and its RMS at −43.0 is 72; the loud tone's peaks at −6.0 are 229 and its RMS at −9.0 is 217.
    middles = [buckets[second * 100 + 50] for second in range(3)]
    assert (answer["floor_db"], answer["rate"], len(buckets)) == (-60.0, 100.0, 300)
    assert middles == [(0, 0, 0), (85, 85, 72), (229, 229, 217)]
