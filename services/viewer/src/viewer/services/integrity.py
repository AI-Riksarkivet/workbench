"""Whether a dataset's keys and references hold: the read behind "Check this dataset", made only when a person asks.

The columns are the ones the description that applies names (`viewer.services.schema.keys_and_references`): each table's
key, of which every row should hold its own and none a null, and each reference, whose value should name a row that is
there. Nothing is repaired and nothing is written.

Who does what. Lance streams the columns, a batch at a time (`plain_rows.SCAN_OPTIONS`); the counting is here, over a
64-bit hash of each key (:func:`key_hashes`). Lance's SQL can count repeats itself (``LanceDataset.sql``,
``GROUP BY … HAVING count(*) > 1``) and is quicker, but it groups the keys whole with no bound this process can set and no
place to stop it at. Measured 2026-12-22 on pylance 15.0.0 with the media image's allocator settings, a key of three
columns (a text of about 8 characters and two int64):

=====================================  ==================  ===================
counting its repeats                   1,000,000 rows      10,000,000 rows
=====================================  ==================  ===================
``LanceDataset.sql``                   0.05 s, +112 MiB    0.26 s, +937 MiB
Arrow's ``group_by``                   0.09 s, +475 MiB    5.4 s, +2,312 MiB
hashed here                            0.09 s, +17 MiB     0.72 s, +100 MiB
=====================================  ==================  ===================

What is held is 8 bytes a row read, so a check reads at most :data:`CHECK_ROWS` rows of a table, and at most the bytes on
disk any scan may (`scans.FILTER_READ_BYTES`): past either, blocks of :data:`BLOCK_ROWS` rows spread evenly over it,
which the finding says (``sampled``). A key found twice in what was read is a fact; none found in a sample is not that
none is there. A reference is judged against EVERY key of the table it names, streamed past the references held, so one
with no target is a fact too; a table with more keys than a scan may read is not judged against at all.

It runs in the pod's scan slot (`workbench.lancekit.scans.in_scan_slot`), and stops itself after :data:`CHECK_SECONDS`, saying of each
finding what it did not reach.

Two different keys share a hash about once in 10^17 pairs (the hash's coefficients are drawn when the process starts). The
repeats found are read again by value where they are few (:data:`VERIFIED_KEYS`), which is also where the examples a
person opens the rows by come from.
"""

from __future__ import annotations

import hashlib
import time
from collections import Counter
from collections.abc import Callable, Iterator, Mapping
from datetime import UTC, datetime
from enum import StrEnum
from typing import Final

import lance
import numpy as np
import numpy.typing as npt
import pyarrow as pa
from pydantic import AwareDatetime, BaseModel, Field

from viewer.services.schema import Connection
from workbench.exceptions import ValidationError
from workbench.lancekit import scans
from workbench.lancekit.cells import bytes_on_disk
from workbench.lancekit.introspect import TableAt, is_text_type
from workbench.lancekit.read_summary import cut, scan_batches
from workbench.lancekit.row_filters import MAX_FILTER_CHARS, quote_column
from workbench.lancekit.scans import SCAN_OPTIONS, require_read_within


type Hashes = npt.NDArray[np.uint64]

#: The most rows of one table a check reads, 8 bytes held for each.
CHECK_ROWS: Final = 16 * 1024 * 1024
#: A table past a bound is read in blocks of this many rows, one in every so many.
BLOCK_ROWS: Final = 64 * 1024
#: How long a check may take, in seconds: inside the scan slot's own time (`scans.FILTER_SECONDS`), so that what was
#: found by then is answered.
CHECK_SECONDS: Final = 10.0
#: The most repeated keys, or values with no target, whose rows are read again by value; past it the count stands on their
#: hashes.
VERIFIED_KEYS: Final = 1_000
#: How many of what was found are shown by their values.
EXAMPLES: Final = 5
#: The longest value hashed in place: a longer one is hashed whole on its own.
INLINE_BYTES: Final = 4096
#: How many of the hashes held are counted at once, so that counting holds little beside them however many are broken.
TALLIED: Final = 1024 * 1024
#: How many bytes of text are hashed at once; each takes 24 more while it is.
HASHED_BYTES: Final = 512 * 1024

#: The clock a check's time is read on.
clock: Callable[[], float] = time.monotonic

_draws: Final = np.random.default_rng()
_COEFFICIENTS: Final[Hashes] = _draws.integers(0, 2**64, size=INLINE_BYTES, dtype=np.uint64) | np.uint64(1)
_SEED: Final[Hashes] = _draws.integers(0, 2**64, size=1, dtype=np.uint64)


class Kind(StrEnum):
    KEY = "key"
    REFERENCE = "reference"


class Example(BaseModel):
    """A key several rows hold, or a value that names no row, as the rows' filters take it, and how many of the rows read
    hold it."""

    values: dict[str, str]
    rows: int


class Finding(BaseModel):
    """What a check found of one table's key, or of one reference."""

    kind: Kind
    table: str
    columns: list[str]
    #: The table and columns a reference names; of a key, none.
    references: str | None = None
    referenced_columns: list[str] = Field(default_factory=list)
    #: The table's rows, and how many of them were read.
    rows: int
    read: int = 0
    #: The rows read were blocks spread evenly over the table.
    sampled: bool = False
    #: Why the read ended before its rows did.
    stopped: str | None = None
    #: How many of the rows read hold no value, by column.
    nulls: dict[str, int] = Field(default_factory=dict)
    #: How many keys several rows hold, or how many values name no row, and how many of the rows read hold them; ``None``
    #: where that was not established, for the reason ``unchecked`` gives.
    keys: int | None = None
    bad_rows: int | None = None
    unchecked: str | None = None
    #: The keys or values with the most rows, first.
    examples: list[Example] = Field(default_factory=list)


class IntegrityReport(BaseModel):
    """What "Check this dataset" answers: made once, at the versions of ``tables``."""

    made_at: AwareDatetime
    tables: dict[str, TableAt]
    #: The columns are the workbench's suggestion: no description applies.
    suggested: bool
    findings: list[Finding]

    @property
    def whole(self) -> bool:
        """Whether time cut nothing of it, so that asking again would find no more."""
        return not any(found.stopped or (found.unchecked or "").startswith(_STOPPED) for found in self.findings)


_STOPPED: Final = "the check stopped"


class OutOfTime(Exception):
    """The check's own time ran out."""


class Watch:
    """The check's time, and whether anyone still waits for it (``check``, `workbench.lancekit.scans.in_scan_slot`'s)."""

    def __init__(self, check: Callable[[], None]) -> None:
        self._check = check
        self._until = clock() + CHECK_SECONDS

    def look(self) -> None:
        self._check()
        if clock() >= self._until:
            cut("time of a check", f"{CHECK_SECONDS:g} s")
            raise OutOfTime

    @property
    def said(self) -> str:
        return f"{_STOPPED} after {CHECK_SECONDS:g} s"


def _mixed(values: Hashes) -> Hashes:
    """Each value's bits spread over the whole word (MurmurHash3's finaliser)."""
    values ^= values >> np.uint64(33)
    values *= np.uint64(0xFF51AFD7ED558CCD)
    values ^= values >> np.uint64(33)
    values *= np.uint64(0xC4CEB9FE1A85EC53)
    values ^= values >> np.uint64(33)
    return values


def _text_hashes(column: pa.Array) -> Hashes:
    """A hash of each value's bytes: the sum of each byte, one added so that none counts for nothing, times its
    position's own random odd coefficient; a value past :data:`INLINE_BYTES` by a digest of its own."""
    column = column.cast(pa.large_binary())
    _, offsets, data = column.buffers()
    ends = np.frombuffer(offsets, dtype=np.int64)[column.offset : column.offset + len(column) + 1]
    held = np.frombuffer(data, dtype=np.uint8) if data is not None else np.empty(0, np.uint8)
    out = np.zeros(len(column), dtype=np.uint64)
    first = 0
    while first < len(column):
        # As many values as their bytes fit, one at least.
        last = max(first + 1, int(np.searchsorted(ends, ends[first] + HASHED_BYTES, side="right")) - 1)
        starts, lengths = ends[first:last] - ends[first], np.diff(ends[first : last + 1])
        long = np.flatnonzero(lengths > INLINE_BYTES)
        if len(long) == 0:
            weighed = held[ends[first] : ends[last]].astype(np.uint64) + np.uint64(1)
            weighed *= _COEFFICIENTS[np.arange(len(weighed)) - np.repeat(starts, lengths)]
            filled = lengths > 0
            if filled.any():
                out[first:last][filled] = np.add.reduceat(weighed, starts[filled])
        else:
            for at in range(first, last):
                value = held[ends[at] : ends[at + 1]]
                if len(value) > INLINE_BYTES:
                    out[at] = int.from_bytes(hashlib.blake2b(value.tobytes(), digest_size=8).digest())
                else:
                    out[at] = ((value.astype(np.uint64) + np.uint64(1)) * _COEFFICIENTS[: len(value)]).sum()
        first = last
    return out


def key_hashes(*columns: pa.Array) -> Hashes:
    """A 64-bit hash of each row's key over ``columns``, equal where the values are: a whole number by its value, whatever
    its width, anything else by its text.

    Raises:
        pa.ArrowNotImplementedError: A column holds values with no text (a list, a blob).
    """
    hashed = np.full(len(columns[0]), _SEED[0], dtype=np.uint64)
    for column in columns:
        if pa.types.is_dictionary(column.type):
            column = column.cast(column.type.value_type)
        if pa.types.is_integer(column.type):
            values = column.cast(pa.int64(), safe=False).fill_null(0).to_numpy(zero_copy_only=False).astype(np.uint64)
        elif pa.types.is_binary(column.type) or pa.types.is_large_binary(column.type):
            values = _text_hashes(column)
        else:
            values = _text_hashes(column.cast(pa.large_string()))
        hashed *= np.uint64(0x9E3779B97F4A7C15)
        hashed += _mixed(values)
        hashed = _mixed(hashed)
    return hashed


def _spread(ds: lance.LanceDataset, columns: list[str]) -> tuple[int, int]:
    """The rows of ``ds``, and that one block of them in how many is read, for the bounds a check is held to."""
    rows, on_disk = ds.count_rows(), bytes_on_disk(ds)
    read = sum(on_disk.get(name, 0) for name in columns)
    return rows, max(1, -(-rows // CHECK_ROWS), -(-read // scans.FILTER_READ_BYTES))


def _batches(ds: lance.LanceDataset, columns: list[str], rows: int, step: int, watch: Watch) -> Iterator[pa.RecordBatch]:
    """The key columns of the rows a check reads: all of them, or every ``step``-th block."""
    projection = {name: quote_column(name) for name in columns}
    watch.look()
    if step == 1:
        for batch in scan_batches(ds, columns=projection, **SCAN_OPTIONS):
            yield batch
            watch.look()
        return
    for start in range(0, rows, BLOCK_ROWS * step):
        yield from scan_batches(ds, columns=projection, offset=start, limit=BLOCK_ROWS, **SCAN_OPTIONS)
        watch.look()


class _Read(BaseModel, arbitrary_types_allowed=True):
    """What a scan of a key's columns held: the hash of each key with no null in it, sorted."""

    hashes: Hashes
    read: int
    nulls: dict[str, int]
    stopped: bool


def _present(batch: pa.RecordBatch) -> pa.RecordBatch:
    """``batch`` without the rows any of whose columns holds none."""
    return batch if all(column.null_count == 0 for column in batch.columns) else pa.record_batch(batch.drop_null())


def _held(ds: lance.LanceDataset, columns: list[str], rows: int, step: int, watch: Watch) -> _Read:
    most = rows if step == 1 else sum(min(BLOCK_ROWS, rows - start) for start in range(0, rows, BLOCK_ROWS * step))
    hashes = np.empty(most, dtype=np.uint64)
    nulls = dict.fromkeys(columns, 0)
    at = read = 0
    stopped = False
    try:
        for batch in _batches(ds, columns, rows, step, watch):
            read += batch.num_rows
            for name, column in zip(columns, batch.columns, strict=True):
                nulls[name] += column.null_count
            kept = _present(batch)
            hashes[at : at + kept.num_rows] = key_hashes(*kept.columns)
            at += kept.num_rows
    except OutOfTime:
        if read == 0:
            raise
        stopped = True
    held = hashes[:at]
    held.sort()
    return _Read(hashes=held, read=read, nulls=nulls, stopped=stopped)


def _tallied(held: Hashes, reached: npt.NDArray[np.bool_] | None) -> tuple[int, int, Hashes]:
    """What is broken among the sorted ``held``: how many keys, how many rows hold them, and the hashes to read again, all
    of them where they are few enough (:data:`VERIFIED_KEYS`) and else those most rows hold. Broken is a key held more
    than once, or, with ``reached`` (at the first of each key's run, whether a target holds it), one no target holds."""
    keys = rows = 0
    worst, most = np.empty(0, np.uint64), np.empty(0, np.int64)
    for at in range(0, len(held), TALLIED):
        part = held[at : at + TALLIED]
        firsts = np.empty(len(part), dtype=bool)
        firsts[0] = at == 0 or held[at - 1] != part[0]
        np.not_equal(part[1:], part[:-1], out=firsts[1:])
        if reached is not None:
            firsts &= ~reached[at : at + len(part)]
        found = part[firsts]
        runs = np.searchsorted(held, found, side="right") - np.flatnonzero(firsts) - at
        if reached is None:
            found, runs = found[runs > 1], runs[runs > 1]
        keys, rows = keys + len(found), rows + int(runs.sum())
        worst, most = np.concatenate([worst, found]), np.concatenate([most, runs])
        if len(worst) > VERIFIED_KEYS:
            top = np.argsort(-most, kind="stable")[:VERIFIED_KEYS]
            worst, most = worst[top], most[top]
    if keys > VERIFIED_KEYS:
        worst = worst[np.argsort(-most, kind="stable")[:EXAMPLES]]
    return keys, rows, np.sort(worst)


def _shown(values: dict[str, object], rows: int) -> Example | None:
    """An example the rows' filters can name, or ``None`` for a value longer than one may."""
    texts = {name: value.decode(errors="replace") if isinstance(value, bytes) else str(value) for name, value in values.items()}
    return Example(values=texts, rows=rows) if all(len(text) <= MAX_FILTER_CHARS for text in texts.values()) else None


def _by_value(ds: lance.LanceDataset, columns: list[str], wanted: Hashes, rows: int, step: int, watch: Watch) -> Counter[tuple[object, ...]] | None:
    """How many of the rows read hold each of the keys that hash to one of the sorted ``wanted``, by their values; ``None``
    where time ran out first."""
    found: Counter[tuple[object, ...]] = Counter()
    try:
        for batch in _batches(ds, columns, rows, step, watch):
            kept = _present(batch)
            hashes = key_hashes(*kept.columns)
            at = np.minimum(np.searchsorted(wanted, hashes), len(wanted) - 1)
            hit = wanted[at] == hashes
            if hit.any():
                counted = pa.table(kept.filter(pa.array(hit)).columns, names=[str(i) for i in range(len(columns))]).group_by(
                    [str(i) for i in range(len(columns))]
                )
                for *values, count in zip(*(column.to_pylist() for column in counted.aggregate([([], "count_all")]).columns), strict=True):
                    found[tuple(values)] += count
    except OutOfTime:
        return None
    return found


def _examples(columns: list[str], found: Mapping[tuple[object, ...], int]) -> list[Example]:
    ordered = sorted(found.items(), key=lambda item: (-item[1], str(item[0])))
    shown = (_shown(dict(zip(columns, values, strict=True)), rows) for values, rows in ordered)
    return [example for example, _ in zip((e for e in shown if e is not None), range(EXAMPLES), strict=False)]


def _begun(kind: Kind, table: str, columns: list[str], ds: lance.LanceDataset, of: Connection | None = None) -> Finding:
    return Finding(
        kind=kind,
        table=table,
        columns=columns,
        references=of.references if of else None,
        referenced_columns=of.referenced_columns if of else [],
        rows=ds.count_rows(),
    )


def _read_into(finding: Finding, ds: lance.LanceDataset, step: int, watch: Watch) -> Hashes:
    """``finding``'s columns read, what the read itself says written on it, and the hashes held."""
    held = _held(ds, finding.columns, finding.rows, step, watch)
    finding.read, finding.nulls, finding.sampled = held.read, held.nulls, step > 1
    finding.stopped = watch.said if held.stopped else None
    if finding.sampled:
        cut("rows a check reads of a table", f"{finding.read:,} of {finding.rows:,} of {finding.table}")
    return held.hashes


def _key(finding: Finding, ds: lance.LanceDataset, watch: Watch) -> None:
    """Count the keys several of the rows read hold."""
    _, step = _spread(ds, finding.columns)
    held = _read_into(finding, ds, step, watch)
    finding.keys, finding.bad_rows, wanted = _tallied(held, None)
    del held
    if finding.keys == 0 or finding.stopped:
        return
    found = _by_value(ds, finding.columns, wanted, finding.rows, step, watch)
    if found is None:
        return
    repeated = {values: rows for values, rows in found.items() if rows > 1}
    if finding.keys <= VERIFIED_KEYS:
        finding.keys, finding.bad_rows = len(repeated), sum(repeated.values())
    finding.examples = _examples(finding.columns, repeated)


def _comparable(finding: Finding, ds: lance.LanceDataset, target: lance.LanceDataset) -> str | None:
    """Why no value of the reference can name a row of its target, or ``None`` where one can."""
    for name, named in zip(finding.columns, finding.referenced_columns, strict=True):
        own, other = ds.schema.field(name).type, target.schema.field(named).type
        if pa.types.is_integer(own) != pa.types.is_integer(other) or is_text_type(own) != is_text_type(other):
            return f"{finding.table}.{name} holds {own} and {finding.references}.{named} {other}, so no row of one can name the other"
    return None


def _reference(finding: Finding, ds: lance.LanceDataset, target: lance.LanceDataset, watch: Watch) -> None:
    """Count the values read that name no row of ``target``."""
    if (why := _comparable(finding, ds, target)) is not None:
        finding.unchecked = why
        return
    try:
        require_read_within(
            target,
            dict.fromkeys(finding.referenced_columns, target.count_rows()),
            doing=f"checking against {finding.references}",
            may="one table's keys may be read within",
            helps="so nothing that names them is judged",
        )
    except ValidationError as exc:
        finding.unchecked = str(exc)
        return
    _, step = _spread(ds, finding.columns)
    held = _read_into(finding, ds, step, watch)
    reached = np.zeros(len(held), dtype=bool)
    try:
        for batch in _batches(target, finding.referenced_columns, target.count_rows(), 1, watch):
            if len(held):
                hashes = key_hashes(*_present(batch).columns)
                # In order, each search starts where the last ended: 13,369,344 held against 16,000,000 keys in 6.4 s, not 21.7.
                hashes.sort()
                at = np.minimum(np.searchsorted(held, hashes), len(held) - 1)
                reached[at[held[at] == hashes]] = True
    except OutOfTime:
        finding.unchecked = f"{watch.said}, before every key of {finding.references} was read"
        return
    finding.keys, finding.bad_rows, wanted = _tallied(held, reached)
    del held, reached
    if finding.keys == 0 or finding.stopped:
        return
    found = _by_value(ds, finding.columns, wanted, finding.rows, step, watch)
    finding.examples = _examples(finding.columns, found or {})


def check_integrity(
    opened: Mapping[str, lance.LanceDataset], keys: list[tuple[str, list[str]]], references: list[Connection], *, suggested: bool, check: Callable[[], None]
) -> IntegrityReport:
    """What the tables ``opened`` hold of ``keys`` and ``references``, each key first, stopping where ``check`` (nobody
    waits) raises and, saying so, once :data:`CHECK_SECONDS` have passed."""
    watch = Watch(check)
    asked: list[tuple[Finding, Callable[[Finding], None]]] = []
    for table, columns in keys:
        ds = opened[table]
        asked.append((_begun(Kind.KEY, table, columns, ds), lambda finding, ds=ds: _key(finding, ds, watch)))
    for reference in references:
        ds, target = opened[reference.table], opened[reference.references]
        begun = _begun(Kind.REFERENCE, reference.table, reference.columns, ds, reference)
        asked.append((begun, lambda finding, ds=ds, target=target: _reference(finding, ds, target, watch)))
    for finding, judge in asked:
        try:
            judge(finding)
        except OutOfTime:
            finding.unchecked = f"{watch.said}, before it was reached"
        except pa.ArrowNotImplementedError:
            finding.unchecked = "its columns hold values that have no text to compare by"
    return IntegrityReport(
        made_at=datetime.now(UTC),
        tables={name: TableAt.of(ds) for name, ds in opened.items()},
        suggested=suggested,
        findings=[finding for finding, _ in asked],
    )


__all__ = ["EXAMPLES", "Example", "Finding", "IntegrityReport", "Kind", "OutOfTime", "Watch", "check_integrity", "key_hashes"]
