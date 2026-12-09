"""Recordings on a ``dir`` catalog, for `derive`'s suites: a light one any decode reads, and a heavy one whose decode needs
more memory than a light one's (`HEAVY`)."""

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


#: The dataset the recordings are in.
DATASET: Final = "lake~wh$sound"
#: One second of a 220 Hz tone, mono at 8 kHz.
LIGHT: Final = (1.0, 8_000, 1)
#: Five seconds of six channels at 768 kHz: a decode holds four seconds of its planes at once
#: (`derive.peaks._REDUCE_SECONDS`), and more while it reduces them. Measured 2026-12-09 on aarch64 (the venv's PyAV
#: 19.0.2, numpy, httpx and `derive.decode` imported first, with `derive.decodes.DECODE_ENVIRONMENT`), the least address
#: space each decodes under, to 4 MiB: :data:`LIGHT` 228 MiB, this 575 MiB. :data:`DECODE_CAP` sits between them with
#: more than 170 MiB on each side. Not measured on x86_64: an address-space limit under emulation counts the emulator's
#: own mappings, so no reading there was taken.
HEAVY: Final = (5.0, 768_000, 6)
#: The address space `derive`'s memory test gives each decode.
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
