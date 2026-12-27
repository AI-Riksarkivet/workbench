"""The one reader of a few rows' cells of any length (`workbench.lancekit.cells`), on a real table."""

import os
import threading
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import lance
import pyarrow as pa
import pytest

from tests.held import peak_of
from workbench.lancekit import cells
from workbench.lancekit.catalog import CALL_THREADS
from workbench.lancekit.one_read import at_once
from workbench.lancekit.read_summary import scan_batches


MIB = 1024 * 1024
#: Far past what any of these reads takes: one that is not back by then never will be.
HUNG_S = 60


def test_long_cells_that_do_not_compress_are_fetched_a_row_at_a_time_whatever_they_are_answered_as(tmp_path: Path) -> None:
    """Lance fetches all it is asked for of a file before the first batch comes, so it is asked for one of them."""
    long = os.urandom(8 * MIB).hex()
    texts = pa.array([long[n:] for n in range(16)], pa.large_string())
    ds = lance.write_dataset(pa.table({"n": pa.array(range(16), pa.int64()), "text": texts}), tmp_path / "t.lance")
    ids = pa.array(reversed(range(16)), pa.uint64())

    # Under a name of its own, as a view set up on a table reads its columns.
    read, peak = peak_of(lambda: cells.read_rows(ds, {"n": "`n`", "label": "`text`"}, cells.shortened(4), ids))

    assert (read.column("n").to_pylist(), read.column("label").to_pylist()) == (list(range(15, -1, -1)), [long[n : n + 4] for n in range(15, -1, -1)])
    # Of the 256 MiB they are, held twice over where they are fetched together.
    assert peak < 200 * MIB


def test_rows_are_asked_for_in_steps_that_grow_while_they_are_short_and_begin_again_after_a_long_one(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Whatever the cells are cut to, since a row's whole length is what the next step may cost."""
    asked: list[int] = []

    def rows_of(ds: lance.LanceDataset, **options: Any) -> Iterator[pa.RecordBatch]:
        batches = list(scan_batches(ds, **options))
        asked.append(sum(batch.num_rows for batch in batches))
        return (batch for batch in batches)

    monkeypatch.setattr(cells, "scan_batches", rows_of)
    pages = [os.urandom(70 * 1024).hex() for _ in range(320)]
    pages[40] = os.urandom(12 * MIB).hex()
    ds = lance.write_dataset(pa.table({"text": pages}), tmp_path / "t.lance")

    read = cells.read_slice(ds, {"text": "left(`text`, 9)"}, cells.shortened(9), limit=80)

    assert read.column("text").to_pylist() == [page[:9] for page in pages[:80]]
    # The long row is among the second sixteen; three short ones after it and the steps grow again.
    assert asked == [2, 4, 8, 16, 16, 1, 1, 1, 2, 4, 8, 16, 1]


def test_a_reader_slower_than_lance_holds_no_more_of_the_cells(tmp_path: Path) -> None:
    """Lance decodes batches ahead of whoever reads them, so what waits must be cut already."""
    long = "a" * (24 * MIB)
    ds = lance.write_dataset(pa.table({"text": pa.array([long] * 16 + ["b"] * 184, pa.large_string())}), tmp_path / "t.lance")
    slower = threading.Event()

    def behind() -> None:
        slower.wait(0.03)  # The reader is behind for as long as a busy host's: the time passed is what is tested.

    read, peak = peak_of(lambda: cells.read_together(ds, {"label": cells.as_it_is("text")}, cells.shortened(4), a_batch=4, check=behind)[0])

    assert read.column("label").to_pylist() == ["aaaa"] * 16 + ["b"] * 184
    # A batch's cells are 96 MiB, and four batches wait.
    assert peak < 200 * MIB


def test_rows_are_answered_in_the_order_asked_with_their_texts_cut_to_what_the_answer_holds(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(cells, "GATHERED_BYTES", 1)  # Each batch's cells are cut as they come.
    text = pa.array(["a" * 900, None, "c" * 900, "d" * 900], pa.string())
    names = pa.array(["one", "two", "one", "two"]).dictionary_encode()
    nested = pa.array([[1] * 5, [2] * 5, [3] * 5, [4] * 500], pa.list_(pa.int64()))
    ds = lance.write_dataset(pa.table({"n": pa.array(range(4), pa.int64()), "text": text, "name": names, "list": nested}), tmp_path / "t.lance")
    asked = {name: cells.as_it_is(name) for name in ds.schema.names}

    read = cells.read_rows(ds, asked, cells.shortened(answer_bytes=900), pa.array([3, 9, 2, 1, 0], pa.uint64()))

    assert (read.column("n").to_pylist(), read.column("name").to_pylist()) == ([3, 2, 1, 0], ["two", "one", "two", "one"])
    # Read in the table's order, two rows a batch: the first two rows pass what the answer may hold, so the next are cut.
    assert [None if cell is None else len(cell) for cell in read.column("text").to_pylist()] == [cells.SHORT_CHARS, cells.SHORT_CHARS, None, 900]
    assert [None if cell is None else len(cell) for cell in read.column("list").to_pylist()] == [None, None, 5, 5]


def test_no_rows_are_answered_without_reading_the_table(tmp_path: Path) -> None:
    """What a filter nothing meets lists."""
    lance.write_dataset(pa.table({"n": pa.array(range(64), pa.int64()), "text": [os.urandom(64 * 1024).hex() for _ in range(64)]}), tmp_path / "t.lance")
    ds = lance.dataset(tmp_path / "t.lance")
    asked = {name: cells.as_it_is(name) for name in ds.schema.names}
    ds.io_stats_incremental()  # The open's own reads.

    none = cells.read_rows(ds, asked, cells.shortened(9), pa.array([], pa.uint64()))

    assert (none.num_rows, ds.io_stats_incremental().read_bytes) == (0, 0)
    assert none.schema == cells.read_rows(ds, asked, cells.shortened(9), pa.array([1], pa.uint64())).schema


def test_a_column_is_answered_as_it_is_whatever_its_name(tmp_path: Path) -> None:
    """The reader measures a long table's rows in a column of its own."""
    named = {"_octets_of_a_row": [f"mine {n}" for n in range(300)], "_octets_of_a_row_": list(range(300))}
    ds = lance.write_dataset(pa.table({**named, "text": ["short"] * 299 + [os.urandom(40 * MIB).hex()]}), tmp_path / "t.lance")

    read = cells.read_slice(ds, {name: cells.as_it_is(name) for name in ds.schema.names}, cells.shortened(9), limit=20)

    assert {name: read.column(name).to_pylist() for name in named} == {name: values[:20] for name, values in named.items()}


def test_pages_of_a_slow_store_keep_no_table_from_being_asked_about(tmp_path: Path) -> None:
    """More of them than the threads tables are asked about on, each held at its first batch."""
    ds = lance.write_dataset(pa.table({"n": range(8), "text": [f"t{n}" for n in range(8)]}), tmp_path / "t.lance")
    under_way, answered = threading.Semaphore(0), threading.Event()

    def held() -> None:
        under_way.release()
        assert answered.wait(HUNG_S)

    def page() -> pa.Table:
        return cells.read_together(ds, {name: cells.as_it_is(name) for name in ds.schema.names}, cells.shortened(), check=held)[0]

    with ThreadPoolExecutor(CALL_THREADS + 1) as people:
        pages = [people.submit(page) for _ in range(CALL_THREADS)]
        try:
            assert all(under_way.acquire(timeout=HUNG_S) for _ in pages)
            asked = people.submit(at_once, [("one", lambda: 1), ("two", lambda: 2)])
            assert asked.result(timeout=5) == {"one": 1, "two": 2}
        finally:
            answered.set()
    assert [page.result().num_rows for page in pages] == [8] * CALL_THREADS


def test_more_pages_than_threads_to_read_beside_them_wait_and_all_answer(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    ds = lance.write_dataset(pa.table({"n": range(8), "text": [f"t{n}" for n in range(8)]}), tmp_path / "t.lance")
    with ThreadPoolExecutor(1) as one, ThreadPoolExecutor(16) as people:
        monkeypatch.setattr(cells, "_BESIDE", one)
        pages = [people.submit(cells.read_slice, ds, {"n": "`n`", "text": "`text`"}, cells.shortened(), limit=8) for _ in range(64)]
        assert {tuple(page.result(timeout=HUNG_S).column("n").to_pylist()) for page in pages} == {tuple(range(8))}
