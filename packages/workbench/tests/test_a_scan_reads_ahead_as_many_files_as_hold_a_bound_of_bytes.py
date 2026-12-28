"""How many fragments a scan reads ahead is bounded by the bytes they hold, never by their rows
(`workbench.lancekit.scans.scan_options`): many small files are read together, heavy ones one at a time."""

from __future__ import annotations

import os
from pathlib import Path

import lance
import pyarrow as pa
import pytest

from workbench.lancekit.scans import scan_options


@pytest.mark.parametrize(
    ("cell", "columns", "ahead"),
    [
        pytest.param(1024, ["cell"], 16, id="light-files"),
        pytest.param(24 * 1024 * 1024, ["cell"], 2, id="files-of-24-MiB-of-which-64-hold-two"),
        pytest.param(24 * 1024 * 1024, ["n"], 16, id="a-light-column-of-heavy-files"),
        pytest.param(1024, [], 1, id="no-column-read"),
    ],
)
def test_a_scan_reads_ahead_what_the_bound_holds(tmp_path: Path, cell: int, columns: list[str], ahead: int) -> None:
    rows = pa.table({"n": range(4), "cell": pa.array([os.urandom(cell) for _ in range(4)], pa.large_binary())})
    held = lance.write_dataset(rows, tmp_path / "t.lance", max_rows_per_file=1)

    assert len(held.get_fragments()) == 4
    assert scan_options(held, columns)["fragment_readahead"] == ahead
