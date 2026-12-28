"""Which rows of a table match a search's words and its filters: every one, as the set of their row ids (ADR 0053).

A map marks them among its points. It holds a point per row in whatever order its chunks came, some still on their way
and some of a sampled map never asked for, and each names its row by its row id; so a set of row ids is judged by each
point as it stands, where a bitmap over the map's own order would be another answer for each way of loading it.

THE SET is a table of blocks, one per 65,536 row ids that hold a match: ``block`` is the row id without its low 16 bits, and
``rows`` those 16 bits of each match, as sorted 16-bit numbers while they are few and as a bitmap of 8,192 bytes, a bit a row,
where that is no longer (:data:`BITMAP_BYTES`): the array and bitmap containers of a Roaring bitmap. Measured 2026-12-27 on
pylance 15.0.0: 115,742 of 145,175 rows weigh 24 KiB, 5,197,711 of 10,000,000 weigh 1.2 MiB, whether a row id is a number of
its own or an address (a fragment and a place in it).

It is whole or it is refused. A filter is judged before it runs by the bounds the plain rows' filters are
(`workbench.lancekit.scans.judged`), and runs in the pod's one scan slot until its deadline or until nobody waits; a set cut
short would leave points dark that match, with nothing on the map to tell them by.
"""

from __future__ import annotations

import functools
import threading
from collections.abc import Callable, Iterator, Sequence
from typing import Any, Final

import lance
import numpy as np
import pyarrow as pa

from viewer.services.integrity import key_hashes
from workbench.arrow_answers import arrow_body, compute, with_metadata
from workbench.build_slots import BuildSlots
from workbench.exceptions import ValidationError
from workbench.lancekit.cells import ROW_ID
from workbench.lancekit.introspect import TableInfo
from workbench.lancekit.predicate import one_of
from workbench.lancekit.read_summary import answered, scan_batches
from workbench.lancekit.row_filters import RowFilter, asked_of, quote_column, where_of
from workbench.lancekit.scans import fragment_steps, in_scan_slot, judged, require_read_within, scan_options


#: The row ids of one block, and the bytes of its bitmap; that many bytes of 16-bit numbers or more are sent as the bitmap.
BLOCK_BITS: Final = 16
BITMAP_BYTES: Final = 8192
#: How many row ids are gathered before they are put into their blocks: 8 MiB of them.
GATHERED: Final = 1 << 20
#: The most different keys held to mark the points of another table by, 8 bytes each.
MOST_KEYS: Final = 1 << 22

SCHEMA: Final = pa.schema([pa.field("block", pa.int64(), nullable=False), pa.field("rows", pa.binary(), nullable=False)])


class Matching:
    """The rows gathered so far, by their blocks."""

    def __init__(self) -> None:
        self._gathered: list[np.ndarray] = []
        self._waiting = 0
        self._blocks: dict[int, np.ndarray] = {}

    def add(self, rowids: np.ndarray) -> None:
        self._gathered.append(rowids)
        self._waiting += len(rowids)
        if self._waiting >= GATHERED:
            self._place()

    def _place(self) -> None:
        rows = _distinct(np.concatenate([np.empty(0, np.uint64), *self._gathered]))
        self._gathered, self._waiting = [], 0
        blocks, starts = np.unique(rows >> np.uint64(BLOCK_BITS), return_index=True)
        for block, low in zip(blocks.tolist(), np.split(rows.astype(np.uint16), starts[1:]), strict=False):
            self._blocks[block] = _joined(self._blocks.get(block), low)

    def table(self) -> pa.Table:
        """The set, its number of rows (``matched``) in the metadata."""
        self._place()
        held = sorted(self._blocks.items())
        matched = sum(int(np.bitwise_count(rows).sum()) if rows.dtype == np.uint8 else len(rows) for _, rows in held)
        blocks = pa.array([block for block, _ in held], pa.int64())
        rows = pa.array([rows.astype(rows.dtype.newbyteorder("<")).tobytes() for _, rows in held], pa.binary())
        return with_metadata(pa.table([blocks, rows], schema=SCHEMA), matched=matched)


def _distinct(values: np.ndarray) -> np.ndarray:
    """``values`` in order, each once. A scan answers its row ids in order, which one pass tells; else they are sorted and
    told apart from their neighbours. Measured 2026-12-28 on numpy 2.4.6: ``np.unique`` hashes whole numbers and takes
    0.4 s a million of them, in order or not, a sort 17 ms and the pass 0.3 ms."""
    if len(values) > 1 and not (values[1:] > values[:-1]).all():
        values = np.sort(values)
        values = values[np.r_[True, values[1:] != values[:-1]]]
    return values


def _held(wanted: np.ndarray, values: np.ndarray) -> np.ndarray:
    """Whether each of ``values`` is among ``wanted``, which is in order: a search of it for each."""
    if len(wanted) == 0:
        return np.zeros(len(values), np.bool_)
    at = np.minimum(np.searchsorted(wanted, values), len(wanted) - 1)
    return wanted[at] == values


def _bitmap(low: np.ndarray) -> np.ndarray:
    held = np.zeros(1 << BLOCK_BITS, dtype=np.bool_)
    held[low] = True
    return np.packbits(held, bitorder="little")


def _joined(held: np.ndarray | None, low: np.ndarray) -> np.ndarray:
    """A block's rows with ``low`` among them: 16-bit numbers while they take fewer bytes than its bitmap."""
    if held is not None and held.dtype == np.uint8:
        return held | _bitmap(low)
    rows = low if held is None else np.union1d(held, low)
    return rows if rows.nbytes < BITMAP_BYTES else _bitmap(rows)


def every_match(
    ds: lance.LanceDataset,
    info: TableInfo,
    filters: tuple[RowFilter, ...],
    words: Any | None,
    slots: BuildSlots,
    stop: threading.Event | None,
    *,
    among: tuple[lance.LanceDataset, Sequence[str]] | None = None,
) -> pa.Table:
    """The rows of ``ds`` that meet every one of ``filters`` and that ``words``, a full-text query, finds. With ``among``,
    another table and the key columns both hold, the rows of that one which hold a matching row's key: the points of a map
    drawn from a table that is not the items' own.

    Raises:
        ValidationError: The filters read or hold more than their bounds, or the match names more keys than are held.
        UnprocessableError: A filter names no column of the table, or an operator or a value its column does not take.
        BuildsBusy: Every scan slot is taken.
        CallerGone: ``stop`` was set.
        ServiceUnavailableError: The read ran past its deadline.
    """
    where = where_of(ds.schema, filters)
    # The columns the filters read: none where an index answers every row of each.
    filtered = [one.column for named in filters for one in asked_of(ds.schema, named)] if where and judged(ds, info, filters) else []
    if among is not None:
        helps = "draw the map from the items' own table"
        for table in (ds, among[0]):
            require_read_within(table, dict.fromkeys(among[1], table.count_rows()), doing="marking the map", may="it may read", helps=helps)

    def read(check: Callable[[], None]) -> pa.Table:
        found = Matching()
        if among is None:
            for batch in _matching(ds, where, words, [], filtered, check):
                found.add(batch.column(ROW_ID).to_numpy())
        else:
            other, keys = among
            alike = _alike(ds.schema, other.schema, keys)
            wanted = _hashed(_matching(ds, where, words, keys, [*filtered, *keys], check), alike)
            for batch in _matching(other, "", None, keys, keys, check):
                rows = batch.column(ROW_ID).to_numpy()
                found.add(rows[_held(wanted, key_hashes(*(read_as(batch.column(name)) for name, read_as in alike)))])
        return found.table()

    return in_scan_slot(slots, stop, read, doing="finding every match", helps="filter by a column with an index")


def match_body(held: pa.Table, *, total: int) -> bytes:
    """``held``, a set of matches, as the body a door answers, with how many rows there are in all. What it answered is the
    rows that match, not the blocks they are told in."""
    body = arrow_body(with_metadata(held, total=total))
    answered(int((held.schema.metadata or {})[b"matched"]))
    return body


def rows_of_keys(ds: lance.LanceDataset, named: pa.Table, slots: BuildSlots, stop: threading.Event | None) -> tuple[np.ndarray, int, int]:
    """The row ids of the rows of ``ds`` whose key a row of ``named``, a table of the key's columns, holds, in the order it
    names them, how many different keys it names, and how many of those no row holds.

    Raises:
        ValidationError: The key columns are more than a read may take.
        BuildsBusy: Every scan slot is taken.
        CallerGone: ``stop`` was set.
        ServiceUnavailableError: The read ran past its deadline.
    """
    keys = named.column_names
    require_read_within(ds, dict.fromkeys(keys, ds.count_rows()), doing="finding the items an answer names", may="it may read", helps="answer fewer columns")
    alike = _alike(ds.schema, named.schema, keys)
    named = named.filter(_whole(named)).combine_chunks()
    if named.num_rows == 0:
        return np.empty(0, np.uint64), 0, 0
    asked, firsts = np.unique(key_hashes(*(read_as(named.column(name).combine_chunks()) for name, read_as in alike)), return_index=True)
    # The first key column narrows the read to the documents named, by its index where it has one.
    where = one_of(ds.schema.field(keys[0]), named.column(keys[0]).unique().to_pylist())

    def read(check: Callable[[], None]) -> tuple[np.ndarray, int]:
        rows, order = [np.empty(0, np.uint64)], [np.empty(0, np.int64)]
        for batch in _matching(ds, where, None, keys, keys, check):
            held = key_hashes(*(read_as(batch.column(name)) for name, read_as in alike))
            at = np.minimum(np.searchsorted(asked, held), len(asked) - 1)
            here = asked[at] == held
            rows.append(batch.column(ROW_ID).to_numpy()[here])
            order.append(firsts[at[here]])
        places = np.concatenate(order)
        return np.concatenate(rows)[np.argsort(places, kind="stable")], len(asked) - len(np.unique(places))

    found, missing = in_scan_slot(slots, stop, read, doing="finding the items an answer names", helps="try again")
    return found, len(asked), missing


def _whole(named: pa.Table) -> pa.ChunkedArray:
    """Whether each row of ``named`` holds a value in every column."""
    return functools.reduce(lambda one, other: compute("and", one, other), (column.is_valid() for column in named.columns))


def _matching(
    ds: lance.LanceDataset, where: str, words: Any | None, columns: Sequence[str], reads: Sequence[str], check: Callable[[], None]
) -> Iterator[pa.RecordBatch]:
    """The matching rows' ``columns`` and row ids, a batch at a time, of a scan that reads the columns ``reads``."""
    asked: dict[str, Any] = {"columns": {name: quote_column(name) for name in columns} or [], "with_row_id": True, **scan_options(ds, reads)}
    if where:
        asked["filter"] = where
    if words is not None:
        # One question of the index whatever the fragments, and its rows come in the order of their scores.
        asked |= {"full_text_query": words, "disable_scoring_autoprojection": True, "prefilter": bool(where)}
    for fragments in [None] if words is not None else fragment_steps(ds):
        for batch in scan_batches(ds, **asked, **({} if fragments is None else {"fragments": fragments})):
            check()
            yield batch
        check()


def _alike(one: pa.Schema, other: pa.Schema, keys: Sequence[str]) -> list[tuple[str, Callable[[pa.Array], pa.Array]]]:
    """Each key column with how it is read so that two tables' values compare: as text where one holds it as a number and
    the other does not."""
    differ = {name: pa.types.is_integer(one.field(name).type) != pa.types.is_integer(other.field(name).type) for name in keys}
    return [(name, (lambda held: held.cast(pa.string())) if differ[name] else (lambda held: held)) for name in keys]


def _hashed(batches: Iterator[pa.RecordBatch], alike: list[tuple[str, Callable[[pa.Array], pa.Array]]]) -> np.ndarray:
    """The hash of each different key ``batches`` name."""
    held, waiting, count = np.empty(0, np.uint64), [], 0

    def fold() -> np.ndarray:
        every = _distinct(np.concatenate([held, *waiting]))
        if len(every) > MOST_KEYS:
            raise ValidationError(f"more than {MOST_KEYS:,} different items match, past what a map drawn from another table is marked by: narrow the filter")
        return every

    for batch in batches:
        waiting.append(key_hashes(*(read_as(batch.column(name)) for name, read_as in alike)))
        count += len(waiting[-1])
        # Folded each :data:`GATHERED` keys, so at most that many are held past the bound before it is met.
        if count >= GATHERED:
            held, waiting, count = fold(), [], 0
    return fold()


__all__ = ["BITMAP_BYTES", "BLOCK_BITS", "every_match", "match_body", "rows_of_keys"]
