"""A recording's waveform is answered as levels on a decibel scale, so quiet sound is as plain to see as loud sound.

Driven through the real viewer and `derive` on their own sockets (`tests.derive_service`) over a real documents table on
the ``dir`` catalog: a three-second stereo WAV holding a second of silence, a second of a quiet tone and a second of a
loud one, each in its left channel alone (as speech is in one channel of a broadcast's), is asked for its waveform at the
viewer's ``/peaks`` door, which `derive` decodes from a link signed for that one cell. The levels are the ones the
viewer answered when it decoded the recording itself, before ADR 0043. Each bucket's levels (its negative
peak, its positive peak and its RMS, each its loudest channel's) come back as bytes over the answer's stated range of
dBFS, so the quiet second stands well clear of the floor and of the loud one, silence is the floor, and the silent right
channel does not pull the RMS down. The answer names the stream's sample rate and the samples one bucket spans, so a
bucket's edges are whole sample numbers.

The channel rule holds for a 5.1 recording too: a second document carries the loud tone in its centre channel alone, and
its levels are that channel's, not a mean over six.
"""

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
#: 1 kHz at 8 kHz: a period is eight samples, a crest and a trough among them, and a three-second recording's bucket is
#: eight samples, so every bucket's peaks are the tone's amplitude and its RMS the amplitude over the square root of two.
_TONE_HZ = 1_000
#: A quiet tone at −40 dBFS and a loud one at −6 dBFS, as 16-bit amplitudes.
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
    """A second of silence, a second of the quiet tone, then a second of the loud one, on the left; the right is silent."""
    left = [0] * _RATE + _tone(_QUIET) + _tone(_LOUD)
    return _wav([left, [0] * len(left)])


def _surround() -> bytes:
    """A second of the loud tone in the centre channel of six (FFmpeg reads a six-channel WAV as 5.1: left, right,
    centre, LFE and the two surrounds), the other five silent."""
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
    answered = read_table(client.get("/api/datasets/lake~wh$sound/documents/tones/peaks"))
    [answer] = answered.to_pylist()

    # The levels are an Arrow column of bytes, three a bucket: nothing to decode on the way to the strip.
    packed = answer["levels"]
    assert (answered.schema.field("levels").type, answered.schema.field("cut").type) == (pa.binary(), CLOSED_TEXT)
    buckets = [tuple(packed[i : i + 3]) for i in range(0, len(packed), 3)]
    # The middle bucket of each second. A level is 255 × (dBFS + 60) / 60: the quiet tone's peaks at −40.0 dBFS are 85
    # and its RMS at −43.0 is 72; the loud tone's peaks at −6.0 are 229 and its RMS at −9.0 is 217.
    middles = [buckets[second * 1000 + 500] for second in range(3)]
    assert (answer["floor_db"], len(buckets)) == (-60.0, 3000)
    # A bucket is 8 of the stream's 8,000 samples a second, both whole numbers: bucket 1,500 is samples 12,000 to 12,007.
    assert (answer["sample_rate"], answer["samples_per_bucket"]) == (8_000, 8)
    assert (answered.schema.field("sample_rate").type, answered.schema.field("samples_per_bucket").type) == (pa.int32(), pa.int64())
    assert middles == [(0, 0, 0), (85, 85, 72), (229, 229, 217)]


def test_a_tone_in_one_channel_of_a_surround_recording_is_answered_at_that_channels_level(client: httpx.Client) -> None:
    [answer] = read_table(client.get("/api/datasets/lake~wh$sound/documents/surround/peaks")).to_pylist()

    # The centre channel's peaks at −6.0 dBFS and its RMS at −9.0, as the two-channel recording's loud second: a mean
    # over the six channels would put the RMS 7.8 dB lower, at 184.
    packed = answer["levels"]
    assert tuple(packed[500 * 3 : 501 * 3]) == (229, 229, 217)
