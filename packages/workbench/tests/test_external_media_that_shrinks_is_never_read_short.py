"""An external media file is read as the window fixed when it was opened: one that shrinks after is an error, not fewer bytes.

A door declares the window's length before it streams (`Content-Length`), so a read that came back short would leave
the client waiting for bytes that never come, or would have to be padded. Driven through `open_blob` over a real table
whose row names a real file: the file is cut after the open, and every read of the lost part fails.
"""

from __future__ import annotations

from pathlib import Path

import lance
import pyarrow as pa
import pytest
from lance import blob_array, blob_field

from workbench.lancekit.blob_reads import open_blob
from workbench.sources import TablesSource


def test_a_file_cut_after_it_was_opened_fails_its_reads_past_the_cut(tmp_path: Path) -> None:
    media = tmp_path / "media.bin"
    media.write_bytes(bytes(range(256)) * 16)
    table = pa.table({"b": blob_array([f"file://{media}"])}, schema=pa.schema([blob_field("b")]))
    ds = lance.write_dataset(table, tmp_path / "t.lance", data_storage_version="2.2", allow_external_blob_outside_bases=True)
    blob = open_blob(ds, "b", 0, TablesSource(name="t", uri=str(tmp_path)))
    assert blob is not None
    with media.open("r+b") as cut:
        cut.truncate(1000)

    with blob:
        with pytest.raises(OSError, match="ends 3096 bytes before the window opened on it"):
            blob.read_range(0, 4096)
        kept = blob.read_range(0, 1000)
    assert kept == (bytes(range(256)) * 4)[:1000]
