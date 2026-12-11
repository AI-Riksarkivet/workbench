"""A waveform's buckets are as fine as its length allows, and each lies at the time the media plays its samples at.

Driven through the real viewer and `derive` on their own sockets (`tests.derive_service`) over a documents table on the
``dir`` catalog, each recording generated here and asked for at the viewer's ``/peaks`` door.

THE BUCKET SIZE. The buckets are all a person can see of the sound however far they zoom in. `derive` gives each
recording the fewest whole samples a bucket that keep it, and a second more than its header says, within 360,000
buckets, and never under a millisecond's: six seconds get a thousand buckets a second (980 at 44.1 kHz, whose
millisecond is 45 whole samples, never 44), an hour just under the hundred, and a longer recording fewer, under the
same cap. The second is room for a header that understates: made buckets fold only in pairs, so a recording half a
second longer than a header exact to the bucket would otherwise get half the buckets.

THE TIME. Bucket 0 is 0 on the media's own clock, the time a media element's ``currentTime`` counts. Measured
2026-12-11 in the browser suite's Chromium (159) with files generated as here: sound whose every stream starts 2 s in
is heard from ``currentTime`` 2 in MP4, WebM and Ogg alike, and a film's soundtrack that starts 2 s in is heard from 2;
sound stamped after a hole is heard straight after what preceded it. So the answer is silent up to the sound's first
frame and reads no later stamp: a frame stamped ten hours after a second of sound follows that second, and a
recording whose first frame is stamped ten hours in is silence up to the four hours a decode covers, cut by length.

A stream that names no sample rate has no bucket edges to state, and is refused as unreadable.
"""

from __future__ import annotations

import io
import struct
import wave
from collections.abc import Iterator
from fractions import Fraction
from pathlib import Path
from typing import Any

import av
import httpx
import numpy as np
import pyarrow as pa
import pytest
from av.audio.stream import AudioStream
from lance import blob_array, blob_field

from tests.arrow_answer import read_table
from tests.derive_service import viewer_and_derive
from tests.identity import ServiceAccountIssuer
from tests.media_catalog import lakehouse_dir, write_table
from tests.openbao import WorkbenchStore


#: The most buckets an answer carries (`workbench.derived_media.MAX_BUCKETS`), as the door's contract states it.
_CAP = 360_000


def _wav(seconds: int, rate: int) -> bytes:
    """``seconds`` of a steady level at ``rate``, mono 8-bit: its length is all a bucket size is chosen from."""
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(1)
        out.setframerate(rate)
        out.writeframes(np.full(seconds * rate, 200, dtype=np.uint8).tobytes())
    return buffer.getvalue()


def _film_whose_sound_starts_late() -> bytes:
    """Six seconds of picture from 0 in Matroska, and 8 kHz sound of a steady level stamped 2 s to 3 s and 4 s to 5 s:
    nothing before the first stretch, and no packet between the two."""
    out = io.BytesIO()
    with av.open(out, mode="w", format="matroska") as container:
        video = container.add_stream("ffv1", rate=25)
        video.width, video.height, video.pix_fmt = 64, 48, "yuv420p"
        sound = container.add_stream("pcm_s16le", rate=8_000, layout="mono")
        for i in range(150):
            picture = av.VideoFrame.from_ndarray(np.zeros((48, 64, 3), dtype=np.uint8), format="rgb24").reformat(format="yuv420p")
            picture.pts = i
            for packet in video.encode(picture):
                container.mux(packet)
        for begins in (2, 4):
            for part in range(8):
                frame = av.AudioFrame.from_ndarray(np.full((1, 1_000), 8_000, dtype=np.int16), format="s16", layout="mono")
                frame.rate, frame.time_base, frame.pts = 8_000, Fraction(1, 8_000), begins * 8_000 + part * 1_000
                for packet in sound.encode(frame):
                    container.mux(packet)
        for packet in [*sound.encode(None), *video.encode(None)]:
            container.mux(packet)
    return out.getvalue()


def _sound(container_format: str, codec: str, rate: int, stretches: list[tuple[float, float]]) -> bytes:
    """Sound alone in ``container_format``: a 1 kHz tone over each ``(stamped at, lasting)`` stretch of seconds, and
    no packet between them."""
    out = io.BytesIO()
    with av.open(out, mode="w", format=container_format) as container:
        stream = container.add_stream(codec, rate=rate, layout="mono")
        assert isinstance(stream, AudioStream)
        size = stream.codec_context.frame_size or 1_000
        to_codec = av.AudioResampler(format=stream.codec_context.format, layout="mono", rate=rate)
        for at, lasting in stretches:
            total = round(lasting * rate)
            for first in range(0, total, size):
                tone = (12_000 * np.sin(2 * np.pi * 1_000 * np.arange(first, min(first + size, total)) / rate)).astype(np.int16)
                frame = av.AudioFrame.from_ndarray(tone[None, :], format="s16", layout="mono")
                frame.rate, frame.time_base, frame.pts = rate, Fraction(1, rate), round(at * rate) + first
                for converted in to_codec.resample(frame):
                    converted.pts, converted.time_base = frame.pts, frame.time_base
                    for packet in stream.encode(converted):
                        container.mux(packet)
        for packet in stream.encode(None):
            container.mux(packet)
    return out.getvalue()


def _rewritten(data: bytes, element: bytes, value: float) -> bytes:
    """A Matroska file with the 8-byte float after ``element``'s id and size set to ``value``."""
    at = data.index(element)
    return data[: at + len(element)] + struct.pack(">d", value) + data[at + len(element) + 8 :]


#: Matroska's Segment Info Duration (in milliseconds) and a track's SamplingFrequency, each an 8-byte float.
_DURATION, _SAMPLING_FREQUENCY = b"\x44\x89\x88", b"\xb5\x88"
_TEN_HOURS = 36_000.0


@pytest.fixture(scope="module")
def recordings() -> dict[str, bytes]:
    # 2 kHz keeps an hour to 7 MB; the rule reads the length and the rate, whatever they are.
    return {
        "clip": _wav(6, 8_000),
        "cd": _wav(6, 44_100),
        "hour": _wav(3_600, 2_000),
        "longer": _wav(3_660, 2_000),
        # 720.5 s at 1 kHz under a header saying 720 s, which is exactly two samples a bucket.
        "understated": _rewritten(_sound("matroska", "pcm_s16le", 1_000, [(0.0, 720.5)]), _DURATION, 720_000.0),
        "late": _film_whose_sound_starts_late(),
        "late-mp4": _sound("mp4", "aac", 48_000, [(2.0, 1.0)]),
        "late-webm": _sound("webm", "libopus", 48_000, [(2.0, 1.0)]),
        "late-ogg": _sound("ogg", "libopus", 48_000, [(2.0, 1.0)]),
        "stamped-far": _sound("matroska", "pcm_s16le", 8_000, [(0.0, 1.0), (_TEN_HOURS, 0.125)]),
        "begins-far": _sound("matroska", "pcm_s16le", 8_000, [(_TEN_HOURS, 0.125)]),
        "no-rate": _rewritten(_sound("matroska", "pcm_s16le", 8_000, [(0.0, 1.0)]), _SAMPLING_FREQUENCY, 0.0),
    }


@pytest.fixture
def client(tmp_path: Path, secret_store: WorkbenchStore, cluster: ServiceAccountIssuer, recordings: dict[str, bytes]) -> Iterator[httpx.Client]:
    catalog = tmp_path / "catalog"
    schema = pa.schema([pa.field("doc_id", pa.string()), blob_field("media"), pa.field("mime", pa.string())])
    docs = pa.table({"doc_id": list(recordings), "media": blob_array(list(recordings.values())), "mime": ["audio/wav"] * len(recordings)}, schema=schema)
    descriptor = {"identity": {"key_fields": ["doc_id"]}, "document": {"table": "docs", "media_blob": "media", "kind": "audio", "mime": "mime"}}
    write_table(catalog, ["wh", "sound", "docs"], docs, descriptor=descriptor)
    with viewer_and_derive({**lakehouse_dir(catalog), **secret_store.viewer(tmp_path)}, cluster, tmp_path) as pair:
        yield pair.viewer


def _waveform(client: httpx.Client, doc: str) -> dict[str, Any]:
    [answer] = read_table(client.get(f"/api/datasets/lake~wh$sound/documents/{doc}/peaks")).to_pylist()
    return answer


def _heard(answer: dict[str, Any]) -> list[tuple[float, float]]:
    """The stretches of the answer whose positive peak is above its floor, in seconds, each rounded to a hundredth."""
    levels = np.frombuffer(answer["levels"], dtype=np.uint8).reshape(-1, 3)[:, 1] > 0
    edges = np.flatnonzero(np.diff(np.concatenate(([False], levels, [False])).astype(np.int8)))
    seconds = answer["samples_per_bucket"] / answer["sample_rate"]
    return [(round(float(a * seconds), 2), round(float(b * seconds), 2)) for a, b in zip(edges[::2], edges[1::2], strict=True)]


@pytest.mark.parametrize(
    ("doc", "sample_rate", "samples_per_bucket", "buckets"),
    [
        # A millisecond of whole samples, the finest there is: 1,000 buckets a second.
        pytest.param("clip", 8_000, 8, 6_000, id="six-seconds"),
        # 44.1 samples a millisecond: 45 a bucket, so no bucket is under a millisecond (44 would be).
        pytest.param("cd", 44_100, 45, 5_880, id="six-seconds-at-44.1-kHz"),
        # 7,200,000 samples and a second's 2,000 more in 360,000 buckets: 21 samples each, 95 buckets a second.
        pytest.param("hour", 2_000, 21, 342_858, id="an-hour"),
        # 7,320,000 samples need 21 a bucket to stay within the cap, the last bucket short.
        pytest.param("longer", 2_000, 21, 348_572, id="past-an-hour"),
        # The header's 720,000 samples are 2 a bucket exactly; with the second's room 3, which hold the 720,500 there
        # are, where buckets of 2 would be folded to 4.
        pytest.param("understated", 1_000, 3, 240_167, id="half-a-second-more-than-its-header-says"),
    ],
)
def test_a_recording_gets_the_finest_buckets_that_keep_it_within_the_cap(
    client: httpx.Client, doc: str, sample_rate: int, samples_per_bucket: int, buckets: int
) -> None:
    answer = _waveform(client, doc)

    assert (answer["sample_rate"], answer["samples_per_bucket"], len(answer["levels"]) // 3, answer["cut"]) == (sample_rate, samples_per_bucket, buckets, None)
    assert len(answer["levels"]) // 3 <= _CAP


def test_a_films_soundtrack_is_silent_until_its_first_frame_and_then_heard_without_a_hole(client: httpx.Client) -> None:
    answer = _waveform(client, "late")

    # The second stretch is stamped 4 s to 5 s and heard from 3 s, straight after the first, as a player plays it.
    assert (answer["duration"], answer["decoded"], _heard(answer)) == (6.0, 4.0, [(2.0, 4.0)])


@pytest.mark.parametrize("doc", ["late-mp4", "late-webm", "late-ogg"])
def test_sound_alone_whose_stream_starts_late_is_heard_at_the_time_its_player_counts(client: httpx.Client, doc: str) -> None:
    answer = _waveform(client, doc)

    [(begins, ends)] = _heard(answer)
    # An encoder's own lead-in and tail are a few hundredths: AAC's first frame is stamped 21 ms before the tone.
    assert (begins, ends, answer["duration"], answer["decoded"], answer["cut"]) == (
        pytest.approx(2.0, abs=0.03),
        pytest.approx(3.0, abs=0.03),
        pytest.approx(3.0, abs=0.03),
        pytest.approx(3.0, abs=0.03),
        None,
    )


def test_a_frame_stamped_hours_after_the_sound_before_it_follows_that_sound(client: httpx.Client) -> None:
    answer = _waveform(client, "stamped-far")

    # The header's length is the stamp's, as a player's time line is; the sound is the 1.125 s there is, in the 29
    # buckets of 321 samples a header of that length gets.
    assert (answer["duration"], answer["decoded"], _heard(answer), answer["cut"]) == (_TEN_HOURS + 0.125, 1.125, [(0.0, 1.16)], None)


def test_sound_whose_first_frame_is_stamped_past_what_a_decode_covers_is_silence_cut_by_length(client: httpx.Client) -> None:
    answer = _waveform(client, "begins-far")

    assert (answer["duration"], answer["decoded"], _heard(answer), answer["cut"]) == (_TEN_HOURS + 0.125, 4 * 3_600.0, [], "length")
    assert len(answer["levels"]) // 3 <= _CAP


def test_a_stream_that_names_no_sample_rate_is_refused_as_unreadable(client: httpx.Client) -> None:
    refused = client.get("/api/datasets/lake~wh$sound/documents/no-rate/peaks")

    assert (refused.status_code, refused.json()["type"]) == (422, "about:blank#unreadable-media")
    assert "the sound stream names no sample rate" in refused.json()["detail"]
