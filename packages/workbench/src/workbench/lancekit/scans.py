"""What a read that no index answers may cost, judged before it runs, and how it is run: the one bound of a filter, whichever
service narrows rows by it, and of the reads that scan as a filter does (a sort, a ranking with no vector index, a match).

A filter is judged by what it reads and what it holds (:func:`judged`), and refused past either by name, with what would
help. One admitted runs in a slot of the pod's (:func:`in_scan_slot`), at most :data:`SCAN_SLOTS` at once, until its
deadline or until nobody waits for it. A pod reserves :data:`SCAN_SLOT_BYTES` for each (`workbench.media.memory`).
"""

from __future__ import annotations

import threading
from collections import OrderedDict
from collections.abc import Callable, Mapping, Sequence
from typing import Any, Final

import lance
import pyarrow as pa

from workbench.build_slots import BuildSlots, CallerGone
from workbench.exceptions import ServiceUnavailableError, ValidationError
from workbench.lancekit.blobs import is_blob_field
from workbench.lancekit.catalog import CallTimeoutError, bounded
from workbench.lancekit.cell_kinds import value_type
from workbench.lancekit.cells import bytes_on_disk, decoded_widths, file_bytes, size_in_words
from workbench.lancekit.introspect import TableAt, TableInfo
from workbench.lancekit.row_filters import RowFilter, asked_of, served_by_index
from workbench.media.memory import MiB, release_memory


#: How many sorts and filtered reads run at once in a pod; one past them is refused with 503 and Retry-After.
SCAN_SLOTS: Final = 1
#: What one of them may hold, which a pod reserves for each slot (`viewer.services.plain_rows.SORT_HELD_BYTES` bounds the rows it keeps).
#: Measured 2026-12-07 on pylance 15.0.0 with the image's allocator settings and the sort's own scan options, at the
#: deepest offset each admits: +150 MB on the 10,000,000-row text column (offset 100,000), +218 MB on a 1,000,000-row
#: 350-character column (83,929) and +215 MB on 150,000 rows of repetitive 3,000-character text (9,977).
SCAN_SLOT_BYTES: Final = 256 * MiB
#: What a sort's TopK holds of each row it keeps: this many times its key's decoded width, and this many bytes beside
#: (measured in `viewer.services.plain_rows`).
SORT_ROW_FACTOR: Final = 5
SORT_ROW_OVERHEAD: Final = 128
SORT_SAMPLE_ROWS: Final = 256
#: What the sample of a column's width reads at most, by its bytes on disk: fewer rows of a column of very long values
#: (:data:`SORT_SAMPLE_ROWS` of texts of 2 MB decoded to 512 MB, held at once to judge whether a sort may hold them).
SAMPLE_BYTES: Final = 4 * MiB
#: The sort's scan: one fragment and one batch decoded ahead, at most :data:`SORT_IO_BUFFER_BYTES` of storage reads
#: buffered and batches of about :data:`SORT_BATCH_BYTES` (pylance 15.0.0 ``scanner``; `lance_docs/lance/guide/performance.md`
#: § Scanning Data: a scan holds up to twice its ``io_buffer_size`` plus a batch per thread, the default buffer is 1/32 of
#: the cgroup limit or 256 MiB without one, and a batch is 8,192 rows whatever their width). Measured 2026-12-07 at
#: offset 0: the 350-character column peaked at +273 MB with the default buffer and +90 MB with 32 MiB; the 3,000-character
#: column at +168 MB with 8,192-row batches and +92 MB with 4 MiB ones; 75 text-sorted pages of the 10,000,000-row table
#: took 2.2 s each, not 1.7 s.
SORT_IO_BUFFER_BYTES: Final = 32 * 1024 * 1024
SORT_BATCH_BYTES: Final = 4 * 1024 * 1024
SCAN_OPTIONS: Final[dict[str, Any]] = {
    "fragment_readahead": 1,
    "batch_readahead": 1,
    "io_buffer_size": SORT_IO_BUFFER_BYTES,
    "batch_size_bytes": SORT_BATCH_BYTES,
}
#: How many fragments a scan reads ahead at the most, and the bytes on disk of the columns it reads that those may hold
#: together (:func:`scan_options`). One read after another each costs its round trips to the store. Measured 2026-12-28 on
#: pylance 15.0.0 behind a store that waits 20 ms a request, 1,000,000 rows in 500 fragments: a text's width sampled in
#: 16.9 s one fragment ahead and 1.1 s with 16, a filter that finds nothing refused at 15 s and answered in 2.0 s, every
#: match in 11.1 s and 0.7 s; an item's labels among 1,000,000 in 29 fragments in 690 ms and 71 ms. A bound in rows is
#: none: five fragments of 90 texts of 2 MB, which a filter is admitted on, held 275 MiB one ahead and 476 to 576 MiB
#: with 16.
FILES_AHEAD: Final = 16
AHEAD_BYTES: Final = 64 * MiB
#: A filter on a column with no index that answers it reads that column whole where few rows match, so before it runs
#: its cost is judged, as a sort's is, over the columns it reads (:func:`judged`), a sort's own among them:
#:
#: - :data:`FILTER_READ_BYTES`, their bytes on disk. Measured 2026-12-21 on pylance 15.0.0 with the scan options below: a
#:   filter that matched nothing read the 10,000,000-row table's text (590 MB) in 0.8-0.9 s from the page cache, its
#:   40 MB of numbers in 0.1 s, and 1.28 GB of vectors in 10.3 s from the disk and 0.9 s from the page cache; the same
#:   questions over a BTREE, a bitmap or an N-gram index took 1 to 90 ms, one of three letters found in 47,854 rows 0.6 s.
#: - :data:`FILTER_HELD_BYTES`, what the scan holds: up to a whole FRAGMENT's values of the filter's columns, decoded, whatever
#:   the scan's batch and buffer sizes are. Peak over the process, the media image's allocator settings: +960 MiB for one
#:   fragment of 3,000,000 texts of 350 characters (1,013 MiB decoded), +345 for one of 1,000,000 (338), +421 for 150,000
#:   of 3,000 characters (429), +90 for six fragments of 500,000 (169 each), +70 for ten of 100,000 (34 each), +61 for ten
#:   of 1,000,000 texts of 77 characters (84 each). So at most 36 MiB past the largest fragment's decoded columns (what is
#:   judged), and with a text search beside it +191 on the 10,000,000 rows: within a slot (:data:`SCAN_SLOT_BYTES`).
FILTER_READ_BYTES: Final = 1024 * 1024 * 1024
FILTER_HELD_BYTES: Final = 192 * 1024 * 1024
#: How long a filtered read may run, seconds: the bytes above from the disk measured, and half as long again.
FILTER_SECONDS: Final = 15.0
#: How many rows' fragments one step of a filter's scan reads, between which it stops if nobody waits for it. A scan that
#: finds nothing answers no batch until it ends, so the steps are what it can be stopped at; ten of them cost the
#: 10,000,000 rows nothing measurable (0.88 s whole, 0.88 s in steps).
FILTER_STEP_ROWS: Final = 1_000_000
#: What Arrow holds of one blob cell a filter reads: Lance's descriptor, never the blob (measured: 554 KB read of 20,000
#: blobs of 80 KB).
BLOB_DESCRIPTOR_BYTES: Final = 64
#: How many (table, version, column) decoded widths one process keeps.
WIDTHS_KEPT: Final = 1024
_widths: OrderedDict[tuple[str, TableAt, str], int] = OrderedDict()
_widths_lock = threading.Lock()


def judged(ds: lance.LanceDataset, info: TableInfo, filters: Sequence[RowFilter], *, sort: str | None = None, kept: int = 0) -> int:
    """How many bytes on disk ``filters`` read where nothing stops them early, the column ``sort`` among them, whose best
    ``kept`` rows a sort holds, judged from the table's statistics and a sample of a text column's width before the read runs. A column an index
    answers (`workbench.lancekit.row_filters.served_by_index`) is read for the rows the index does not cover alone.

    Raises:
        ValidationError: It reads more than :data:`FILTER_READ_BYTES`, or holds more than :data:`FILTER_HELD_BYTES`; the
            message names the bound, the figure and what would help.
    """
    rows = ds.count_rows()
    covered = {index.name: index.num_rows_indexed for index in ds.describe_indices()}
    unread: dict[str, int] = {}
    for asked in [one for named in filters for one in asked_of(ds.schema, named)]:
        field = ds.schema.field(asked.column)
        over = [index for index in info.indexes if index.columns == [asked.column] and served_by_index(asked, field, {index.index_type})]
        left = max(0, rows - max((covered.get(index.name, 0) for index in over), default=0))
        unread[asked.column] = max(unread.get(asked.column, 0), left)
    if sort is not None:
        unread[sort] = rows
    helps = "an index on the column (N-gram for contains, B-tree or bitmap for the rest) would answer it, or filter by another column"
    read = require_read_within(ds, unread, doing="filtering", may="a filter may read", helps=helps)
    together = max((fragment.metadata.physical_rows for fragment in ds.get_fragments()), default=0)
    held = sum(_held_width(ds, name, rows) * min(left, together) for name, left in unread.items() if left)
    if sort is not None:
        held += kept * (SORT_ROW_FACTOR * _held_width(ds, sort, rows) + SORT_ROW_OVERHEAD)
    if held > FILTER_HELD_BYTES:
        raise ValidationError(
            f"filtering holds about {size_in_words(held)} of {_scanned(unread)} at once, past the {size_in_words(FILTER_HELD_BYTES)} a filter may hold; {helps}"
        )
    return read


def scan_options(ds: lance.LanceDataset, columns: Sequence[str]) -> dict[str, Any]:
    """The options of a scan of ``columns``: :data:`SCAN_OPTIONS`, with as many fragments ahead as hold
    :data:`AHEAD_BYTES` of those columns on disk, each fragment counted as the largest there is, so a table of many small
    files is not read one round trip after another and one of heavy files is read as before. It asks the table's
    statistics (a request a data file, :func:`workbench.lancekit.cells.bytes_on_disk`), which a scan judged before it
    runs has asked already; one that reads no column, as where an index answers a filter, asks nothing."""
    if not columns:
        return SCAN_OPTIONS
    on_disk = bytes_on_disk(ds)
    read = sum(on_disk.get(name, 0) for name in columns)
    ahead = FILES_AHEAD
    if read > AHEAD_BYTES:
        largest = min(read, max(file_bytes(fragment) or read for fragment in ds.get_fragments()))
        ahead = max(1, min(FILES_AHEAD, AHEAD_BYTES // largest))
    return SCAN_OPTIONS | {"fragment_readahead": ahead}


def _scanned(unread: Mapping[str, int]) -> str:
    return " and ".join(repr(name) for name, left in unread.items() if left)


def require_read_within(ds: lance.LanceDataset, unread: Mapping[str, int], *, doing: str, may: str, helps: str) -> int:
    """How many bytes on disk a scan of ``unread`` reads, each column's name with how many of its rows no index answers,
    judged from the table's own statistics before it runs: the one bound every read with no index to answer it is held
    to, a filter's columns and a ranking's vectors alike (:data:`FILTER_READ_BYTES`). Where an index answers every row
    nothing is read, and nothing asked: the statistics are a request for each of the table's data files.

    Raises:
        ValidationError: It is more; the message names what was ``doing`` it, the bound (``may``), the figure and what
            ``helps``.
    """
    if not any(unread.values()):
        return 0
    rows, on_disk = ds.count_rows(), bytes_on_disk(ds)
    read = sum(on_disk.get(name, 0) * left // max(1, rows) for name, left in unread.items() if left)
    if read > FILTER_READ_BYTES:
        raise ValidationError(
            f"{doing} reads {_scanned(unread)} whole, {size_in_words(read)} on disk, past the {size_in_words(FILTER_READ_BYTES)} {may}; {helps}"
        )
    return read


def _held_width(ds: lance.LanceDataset, name: str, rows: int) -> int:
    """The bytes a scan holds per value of column ``name``: a fixed-width type's own, a blob's descriptor, any other's as a
    sample of it decodes (:func:`decoded_width`)."""
    field = ds.schema.field(name)
    if is_blob_field(field):
        return BLOB_DESCRIPTOR_BYTES
    t = value_type(field)
    count, item = (t.list_size, t.value_type) if pa.types.is_fixed_size_list(t) else (1, t)
    try:
        return max(1, count * item.bit_width // 8)
    except ValueError:  # Arrow's answer for a type of no fixed width.
        return decoded_width(ds, name, rows)


def in_scan_slot[T](
    slots: BuildSlots,
    stop: threading.Event | None,
    read: Callable[[Callable[[], None]], T],
    *,
    doing: str = "filtering",
    helps: str = "filter by a column with an index",
) -> T:
    """``read``, a read that scans what no index answers, in one of ``slots``, its caller waiting at most
    :data:`FILTER_SECONDS`. It is handed a check that ends it between two steps once nobody waits for it; one of a single
    step, as a sort is, runs until Lance answers. The slot is the read's own: a step past the deadline keeps it until
    Lance answers, so no second read's memory is added to its.

    Raises:
        BuildsBusy: Every slot is taken.
        CallerGone: ``stop`` was set.
        ServiceUnavailableError: The deadline passed.
    """
    late = threading.Event()

    def check() -> None:
        if late.is_set() or (stop is not None and stop.is_set()):
            raise CallerGone("nobody waits for this read")

    def held() -> T:
        check()  # It may have waited for a thread past its time.
        with slots.acquire():
            try:
                return read(check)
            finally:
                release_memory()

    try:
        return bounded(held, timeout=FILTER_SECONDS)
    except CallTimeoutError as exc:
        late.set()
        raise ServiceUnavailableError(f"{doing} took longer than {FILTER_SECONDS:g} s and was given up; {helps}") from exc


def fragment_steps(ds: lance.LanceDataset) -> list[list[lance.LanceFragment]]:
    """The table's fragments in order, as many together as hold :data:`FILTER_STEP_ROWS` rows."""
    steps: list[list[lance.LanceFragment]] = [[]]
    rows = 0
    for fragment in ds.get_fragments():
        if rows >= FILTER_STEP_ROWS:
            steps.append([])
            rows = 0
        steps[-1].append(fragment)
        rows += fragment.metadata.physical_rows
    return [step for step in steps if step]


def decoded_width(ds: lance.LanceDataset, name: str, rows: int) -> int:
    """The bytes Arrow holds per value of column ``name`` once decoded, from at most :data:`SORT_SAMPLE_ROWS` evenly spaced
    rows and about :data:`SAMPLE_BYTES` on disk, each decoded by itself, kept per table version and column for the process (a version's
    values never change)."""
    key = (ds.uri, TableAt.of(ds), name)
    with _widths_lock:
        if (kept := _widths.get(key)) is not None:
            _widths.move_to_end(key)
            return kept
    if rows == 0:
        return 0
    taken = min(rows, SORT_SAMPLE_ROWS, max(1, SAMPLE_BYTES * rows // max(1, bytes_on_disk(ds)[name])))
    sizes = decoded_widths(ds, name, [i * (rows - 1) // max(1, taken - 1) for i in range(taken)])
    # At least what a value takes on disk, which tells of long ones the sample missed.
    width = max(-(-sum(sizes) // max(1, len(sizes))), bytes_on_disk(ds)[name] // rows)
    with _widths_lock:
        _widths[key] = width
        while len(_widths) > WIDTHS_KEPT:
            _widths.popitem(last=False)
    return width


__all__ = [
    "BLOB_DESCRIPTOR_BYTES",
    "FILTER_HELD_BYTES",
    "FILTER_READ_BYTES",
    "FILTER_SECONDS",
    "SCAN_OPTIONS",
    "SCAN_SLOTS",
    "SCAN_SLOT_BYTES",
    "SORT_ROW_FACTOR",
    "SORT_ROW_OVERHEAD",
    "decoded_width",
    "fragment_steps",
    "in_scan_slot",
    "judged",
    "require_read_within",
    "scan_options",
]
