"""A waveform's levels are bytes on a decibel scale, each the level of its bucket's loudest channel."""

import io
import math
import struct
import wave
from collections.abc import Iterator
from pathlib import Path

import httpx
import pyarrow as pa
import pytest
from lance import blob_array, blob_field

from tests.arrow_answer import read_table
from tests.derive_service import viewer_and_derive
from tests.identity import ServiceAccountIssuer
from tests.media_catalog import lakehouse_dir, write_table
from tests.openbao import WorkbenchStore
from workbench.arrow_answers import CLOSED_TEXT


_RATE = 8_000
#: A period is eight samples here, and so is a bucket: every bucket's peaks are the tone's amplitude, and its RMS is that
#: over the square root of two.
_TONE_HZ = 1_000
#: The 16-bit amplitudes of -40 dBFS and -6 dBFS.
_QUIET, _LOUD = 327, 16_383


def _tone(amplitude: int) -> list[int]:
    return [round(amplitude * math.sin(2 * math.pi * _TONE_HZ * i / _RATE)) for i in range(_RATE)]


def _wav(channels: list[list[int]]) -> bytes:
    """``channels``, each a channel's samples, as a 16-bit WAV."""
    samples = [sample for frame in zip(*channels, strict=True) for sample in frame]
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as out:
        out.setnchannels(len(channels))
        out.setsampwidth(2)
        out.setframerate(_RATE)
        out.writeframes(struct.pack(f"<{len(samples)}h", *samples))
    return buffer.getvalue()


def _recording() -> bytes:
    """A second each of silence, the quiet tone and the loud one in the left channel, the right silent."""
    left = [0] * _RATE + _tone(_QUIET) + _tone(_LOUD)
    return _wav([left, [0] * len(left)])


def _surround() -> bytes:
    """A second of the loud tone in the centre channel alone of a six-channel WAV, which FFmpeg reads as 5.1."""
    silent = [0] * _RATE
    return _wav([silent, silent, _tone(_LOUD), silent, silent, silent])


@pytest.fixture
def client(tmp_path: Path, secret_store: WorkbenchStore, cluster: ServiceAccountIssuer) -> Iterator[httpx.Client]:
    catalog = tmp_path / "catalog"
    schema = pa.schema([pa.field("doc_id", pa.string()), blob_field("media"), pa.field("mime", pa.string())])
    docs = pa.table({"doc_id": ["tones", "surround"], "media": blob_array([_recording(), _surround()]), "mime": ["audio/wav"] * 2}, schema=schema)
    descriptor = {"identity": {"key_fields": ["doc_id"]}, "document": {"table": "docs", "media_blob": "media", "kind": "audio", "mime": "mime"}}
    write_table(catalog, ["wh", "sound", "docs"], docs, descriptor=descriptor)
    with viewer_and_derive({**lakehouse_dir(catalog), **secret_store.viewer(tmp_path)}, cluster, tmp_path) as pair:
        yield pair.viewer


def test_a_quiet_and_a_loud_tone_stand_apart_on_the_decibel_scale_and_silence_is_its_floor(client: httpx.Client) -> None:
    answered = read_table(client.get("/api/datasets/lake~wh$sound/documents/peaks?key=tones"))
    [answer] = answered.to_pylist()

    # A bucket is three bytes: its negative peak, its positive peak and its RMS.
    packed = answer["levels"]
    assert (answered.schema.field("levels").type, answered.schema.field("cut").type) == (pa.binary(), CLOSED_TEXT)
    buckets = [tuple(packed[i : i + 3]) for i in range(0, len(packed), 3)]
    # The middle bucket of each second. A level is 255 * (dBFS + 60) / 60, so peaks at -40 and -6 dBFS are 85 and 229, and
    # an RMS 3 dB below them 72 and 217.
    middles = [buckets[second * 1000 + 500] for second in range(3)]
    assert (answer["floor_db"], len(buckets)) == (-60.0, 3000)
    assert (answer["sample_rate"], answer["samples_per_bucket"]) == (8_000, 8)
    assert (answered.schema.field("sample_rate").type, answered.schema.field("samples_per_bucket").type) == (pa.int32(), pa.int64())
    assert middles == [(0, 0, 0), (85, 85, 72), (229, 229, 217)]


def test_a_tone_in_one_channel_of_a_surround_recording_is_answered_at_that_channels_level(client: httpx.Client) -> None:
    [answer] = read_table(client.get("/api/datasets/lake~wh$sound/documents/peaks?key=surround")).to_pylist()

    # A mean over the six channels would put the RMS 7.8 dB lower, at 184.
    packed = answer["levels"]
    assert tuple(packed[500 * 3 : 501 * 3]) == (229, 229, 217)
