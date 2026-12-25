"""A cold read of `derive`'s answer (a waveform, a spectrogram's coarse levels, a finer tile) takes one of the viewer's
``DERIVE_READS`` slots for as long as `derive` takes, and one past them is refused at once with 503 and Retry-After,
`derive` never asked; a kept answer takes no slot, so it is served while every slot is held.

Driven through the real viewer on its own socket over a documents table on the ``dir`` catalog, beside a stand-in
`derive` that holds each ask until the test lets it go.
"""

from __future__ import annotations

import base64
import io
import json
import threading
import time
import wave
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import httpx
import pyarrow as pa
import pytest
from fastapi import FastAPI, Response
from lance import blob_array, blob_field

from tests.loopback import listening, served
from tests.media_catalog import lakehouse_dir, write_table
from tests.openbao import WorkbenchStore
from viewer.core.config import DERIVE_READS, ViewerSettings, get_viewer_settings
from viewer.main import create_viewer_app
from workbench.derived_media import SpectrogramAsked


_PEAKS: dict[str, Any] = {
    "duration": 1.0,
    "decoded": 1.0,
    "sample_rate": 8_000,
    "samples_per_bucket": 8,
    "audio": True,
    "floor_db": -60.0,
    "levels": base64.b64encode(bytes(3 * 1_000)).decode(),
    "cut": None,
}
_SPECTROGRAM: dict[str, Any] = {
    "duration": 1.0,
    "decoded": 1.0,
    "sample_rate": 8_000,
    "samples_per_column": 80,
    "window": 320,
    "bands": 96,
    "low_hz": 0.0,
    "high_hz": 4_000.0,
    "floor_db": -100.0,
    "columns": 100,
    "levels": 1,
    "coarse_level": 0,
    "audio": True,
    "cells": base64.b64encode(bytes(96 * 100)).decode(),
    "cut": None,
}
_DOCS = ["one", "two", "three"]


class _HeldDerive:
    """`derive`'s doors, each ask held while ``gate`` is shut and counted as it arrives."""

    def __init__(self) -> None:
        self.gate = threading.Event()
        self.gate.set()
        self.asks = 0
        self._lock = threading.Lock()
        self.app = FastAPI(title="derive stand-in")
        self.app.post("/api/v1/peaks")(self._peaks)
        self.app.post("/api/v1/spectrogram")(self._spectrogram)

    def _held(self, answer: dict[str, Any]) -> Response:
        with self._lock:
            self.asks += 1
        self.gate.wait(30)
        return Response(json.dumps(answer), media_type="application/json")

    def _peaks(self) -> Response:
        return self._held(_PEAKS)

    def _spectrogram(self, _asked: SpectrogramAsked) -> Response:
        return self._held(_SPECTROGRAM)

    def wait_for(self, asks: int) -> None:
        deadline = time.monotonic() + 15
        while self.asks < asks:
            if time.monotonic() > deadline:
                raise TimeoutError(f"derive was asked {self.asks} times, not {asks}")
            time.sleep(0.02)


def _wav() -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(8_000)
        out.writeframes(bytes(16_000))
    return buffer.getvalue()


@pytest.fixture
def held(tmp_path: Path, secret_store: WorkbenchStore) -> Iterator[tuple[httpx.Client, _HeldDerive]]:
    catalog = tmp_path / "catalog"
    schema = pa.schema([pa.field("doc_id", pa.string()), blob_field("media"), pa.field("mime", pa.string())])
    sound = _wav()
    docs = pa.table({"doc_id": _DOCS, "media": blob_array([sound] * len(_DOCS)), "mime": ["audio/wav"] * len(_DOCS)}, schema=schema)
    descriptor = {"identity": {"key_fields": ["doc_id"]}, "document": {"table": "docs", "media_blob": "media", "kind": "audio", "mime": "mime"}}
    write_table(catalog, ["wh", "sound", "docs"], docs, descriptor=descriptor)
    stand_in = _HeldDerive()
    with listening() as derive_socket, served(stand_in.app, derive_socket) as derive_url:
        settings = ViewerSettings.model_validate({**lakehouse_dir(catalog), **secret_store.viewer(tmp_path), "VIEWER_DERIVE_URL": derive_url})
        viewer = create_viewer_app(settings)
        viewer.dependency_overrides[get_viewer_settings] = lambda: settings
        with (
            listening() as viewer_socket,
            served(viewer, viewer_socket) as viewer_url,
            httpx.Client(base_url=viewer_url, timeout=60) as client,
        ):
            yield client, stand_in
            stand_in.gate.set()


def _doc(doc: str, read: str) -> str:
    return f"/api/datasets/lake~wh$sound/documents/{read}?key={doc}"


def test_a_cold_read_past_the_viewers_slots_is_refused_with_retry_after_and_a_kept_one_is_served(held: tuple[httpx.Client, _HeldDerive]) -> None:
    client, stand_in = held
    assert DERIVE_READS == 2
    assert client.get(_doc("three", "spectrogram")).status_code == 200
    stand_in.gate.clear()
    with ThreadPoolExecutor(DERIVE_READS) as pool:
        holding = [pool.submit(client.get, _doc("one", "peaks")), pool.submit(client.get, _doc("two", "spectrogram/0/0"))]
        stand_in.wait_for(1 + DERIVE_READS)

        refused = client.get(_doc("three", "peaks"))
        kept = client.get(_doc("three", "spectrogram/0/0"))
        asked_while_busy = stand_in.asks

        stand_in.gate.set()
        held_through = [future.result().status_code for future in holding]

    assert (refused.status_code, refused.headers.get("retry-after")) == (503, "5")
    assert refused.json()["detail"] == f"all {DERIVE_READS} derive answer build slots are busy; try again shortly"
    assert (kept.status_code, asked_while_busy, held_through) == (200, 1 + DERIVE_READS, [200, 200])
    assert client.get(_doc("three", "peaks")).status_code == 200
