"""Two recordings in a directory catalog, a light one and one whose decode needs more memory than the light one's."""

from __future__ import annotations

import io
import wave
from pathlib import Path
from typing import Final

import numpy as np
import pyarrow as pa
import pytest
from lance import blob_array, blob_field

from tests.media_catalog import lakehouse_dir, write_table


DATASET: Final = "lake~wh$sound"
#: One second of a 220 Hz tone, mono at 8 kHz.
LIGHT: Final = (1.0, 8_000, 1)
#: Five seconds of six channels at 768 kHz. The least address space its decode runs in is 572 MiB, and :data:`LIGHT`'s
#: 228 MiB (PyAV 19.0.2, aarch64, 2026-12-22), with :data:`DECODE_CAP` between them.
HEAVY: Final = (5.0, 768_000, 6)
#: The address space the memory test gives each decode.
DECODE_CAP: Final = 400 * 1024 * 1024


def _wav(seconds: float, rate: int, channels: int) -> bytes:
    tone = (np.sin(2 * np.pi * 220 * np.arange(int(seconds * rate)) / rate) * 8_000).astype(np.int16)
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as out:
        out.setnchannels(channels)
        out.setsampwidth(2)
        out.setframerate(rate)
        out.writeframes(np.repeat(tone[:, None], channels, axis=1).tobytes())
    return buffer.getvalue()


@pytest.fixture
def recordings(tmp_path: Path) -> dict[str, object]:
    """The viewer's source settings for a documents table holding ``light`` and ``heavy``."""
    catalog = tmp_path / "catalog"
    schema = pa.schema([pa.field("doc_id", pa.string()), blob_field("media"), pa.field("mime", pa.string())])
    docs = pa.table({"doc_id": ["light", "heavy"], "media": blob_array([_wav(*LIGHT), _wav(*HEAVY)]), "mime": ["audio/wav"] * 2}, schema=schema)
    descriptor = {"identity": {"key_fields": ["doc_id"]}, "document": {"table": "docs", "media_blob": "media", "kind": "audio", "mime": "mime"}}
    write_table(catalog, ["wh", "sound", "docs"], docs, descriptor=descriptor)
    return lakehouse_dir(catalog)
