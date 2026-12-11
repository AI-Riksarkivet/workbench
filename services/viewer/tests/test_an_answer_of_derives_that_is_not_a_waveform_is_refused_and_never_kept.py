"""What `derive` answers is validated whole before the viewer keeps or serves any of it.

The viewer keeps a document's waveform per document version, so an answer it admitted wrongly would be served to
everyone until the document changed. Driven through the real viewer on its own socket over a documents table on the
``dir`` catalog, beside a stand-in `derive` whose answer the test sets: each answer that breaks one rule of
`workbench.derived_media.Peaks` (levels that are not three bytes a bucket, sound claimed where there is none, a scale
with no floor, more decoded than there is, buckets that are not the ones the decoded samples fill) gives the person a
502 naming the rule, and nothing of it is kept: the same request, once the stand-in answers a waveform, is served it.
"""

from __future__ import annotations

import base64
import io
import json
import socket
import wave
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import httpx
import pyarrow as pa
import pytest
from fastapi import FastAPI, Response
from lance import blob_array, blob_field

from tests.arrow_answer import read_table
from tests.derive_service import served
from tests.media_catalog import lakehouse_dir, write_table
from tests.openbao import WorkbenchStore
from viewer.core.config import ViewerSettings, get_viewer_settings
from viewer.main import create_viewer_app


def _levels(buckets: int) -> str:
    return base64.b64encode(bytes(3 * buckets)).decode()


#: A second of sound at 8 kHz in buckets of 8 samples: what `derive` answers for the recording below.
_GOOD: dict[str, Any] = {
    "duration": 1.0,
    "decoded": 1.0,
    "sample_rate": 8_000,
    "samples_per_bucket": 8,
    "audio": True,
    "floor_db": -60.0,
    "levels": _levels(1_000),
    "cut": None,
}


class _StandIn:
    """`derive`'s waveform door, answering what the test last set."""

    def __init__(self) -> None:
        self.answer: dict[str, Any] = _GOOD
        self.app = FastAPI(title="derive stand-in")
        self.app.post("/api/v1/peaks")(self._peaks)

    def _peaks(self) -> Response:
        # Python's own JSON writes a float that is no number as ``NaN``, which a careless decoder would send.
        return Response(json.dumps(self.answer), media_type="application/json")


def _free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def _wav() -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(8_000)
        out.writeframes(bytes(16_000))
    return buffer.getvalue()


@pytest.fixture
def asked(tmp_path: Path, secret_store: WorkbenchStore) -> Iterator[tuple[httpx.Client, _StandIn]]:
    catalog = tmp_path / "catalog"
    schema = pa.schema([pa.field("doc_id", pa.string()), blob_field("media"), pa.field("mime", pa.string())])
    docs = pa.table({"doc_id": ["tone"], "media": blob_array([_wav()]), "mime": ["audio/wav"]}, schema=schema)
    descriptor = {"identity": {"key_fields": ["doc_id"]}, "document": {"table": "docs", "media_blob": "media", "kind": "audio", "mime": "mime"}}
    write_table(catalog, ["wh", "sound", "docs"], docs, descriptor=descriptor)
    stand_in = _StandIn()
    derive_port, viewer_port = _free_port(), _free_port()
    settings = ViewerSettings.model_validate(
        {**lakehouse_dir(catalog), **secret_store.viewer(tmp_path), "VIEWER_DERIVE_URL": f"http://127.0.0.1:{derive_port}"}
    )
    viewer = create_viewer_app(settings)
    viewer.dependency_overrides[get_viewer_settings] = lambda: settings
    with (
        served(stand_in.app, derive_port),
        served(viewer, viewer_port),
        httpx.Client(base_url=f"http://127.0.0.1:{viewer_port}", timeout=60) as client,
    ):
        yield client, stand_in


@pytest.mark.parametrize(
    ("broken", "rule"),
    [
        pytest.param({"levels": base64.b64encode(bytes(2_999)).decode()}, "levels is three bytes a bucket", id="levels-not-three-a-bucket"),
        pytest.param({"audio": False}, "a waveform with no sound has no levels", id="no-sound-yet-levels"),
        pytest.param({"floor_db": 0.0}, "floor_db: Input should be less than 0", id="a-scale-with-no-floor"),
        pytest.param({"floor_db": float("nan")}, "floor_db: Input should be a finite number", id="a-floor-that-is-no-number"),
        pytest.param({"decoded": 2.0, "levels": _levels(2_000)}, "decoded is longer than duration", id="more-decoded-than-there-is"),
        pytest.param({"levels": _levels(999)}, "levels does not hold the buckets its decoded samples fill", id="a-bucket-missing"),
        pytest.param({"samples_per_bucket": 80}, "levels does not hold the buckets its decoded samples fill", id="buckets-of-another-size"),
    ],
)
def test_an_answer_that_breaks_a_rule_is_a_502_naming_it_and_the_next_good_answer_is_served(
    asked: tuple[httpx.Client, _StandIn], broken: dict[str, Any], rule: str
) -> None:
    client, stand_in = asked
    stand_in.answer = {**_GOOD, **broken}

    refused = client.get("/api/datasets/lake~wh$sound/documents/tone/peaks")

    assert (refused.status_code, rule in refused.json()["detail"]) == (502, True), refused.text
    assert refused.json()["detail"].startswith("derive answered something that is not a waveform: ")

    stand_in.answer = _GOOD
    [served_now] = read_table(client.get("/api/datasets/lake~wh$sound/documents/tone/peaks")).to_pylist()
    assert (served_now["samples_per_bucket"], len(served_now["levels"])) == (8, 3_000)
