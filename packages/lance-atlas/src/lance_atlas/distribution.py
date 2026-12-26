"""How a column's values are spread over a table, or over the points someone selected, for the bars beside a map.

A page counts a selection's documents, clusters and channels itself: they are in the chunks it holds. What it cannot
count is a column no chunk carries (a duration, a year), and the whole of a space it drew only a sample of. Both are
answered here in one shape, so a selection counted in the steps of the whole (``like``) is drawn beside it.

A read is made in steps, taken in an order whose every beginning is spread over what was asked of, so what a bound left
out is no one part of it: it starts no step once it holds :data:`READ_BYTES` (of names, :data:`NAMES_BYTES`) or
:data:`READ_SECONDS` have passed, and a selection past :data:`SELECTED_ROWS` is read at that many of its rows, evenly
spaced. The bounds are judged between steps: one that Lance is reading runs to its end.

Lance cuts each text to :data:`NAME_CHARS` as it reads it, so what is held of a step is its rows' short names, however long
the texts are. Two things it holds whole. The texts of a batch, before it cuts them: so :data:`TEXTS_AT_ONCE` are decoded at
once, a batch at a time, whatever their lengths are said to be. And what a step fetches, compressed, before its first batch
comes: so a step asks for as many rows as the table's own statistics say fit :data:`STEP_BYTES` on disk. An average is all
those say: long texts that compress to little, few among very many short ones, are fetched together where they lie together.
"""

from __future__ import annotations

import itertools
import operator
import time
from collections.abc import Callable, Iterator, Sequence
from typing import Annotated, Any, Final, Literal, Self, cast

import lance
import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
from lance import FieldStatistics
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, StringConstraints, model_validator

from lance_atlas.chunks import CHUNK_ROWS, Span, live_rows
from lance_atlas.errors import RangeError, SpaceError
from lance_atlas.reads import Reads


#: The most a read of a table's numbers holds before it stops, in Arrow bytes: 16,000,000 32-bit ones.
READ_BYTES: Final = 64 << 20
#: The same of names, which are held as each step's distinct ones with their counts. Putting them together takes several
#: times what is held: measured on a column of 10,000,000 texts no two of which are alike, 295 MB more resident at 64 MiB and
#: 82 MB at 16, where malloc gives freed memory back at once.
NAMES_BYTES: Final = 16 << 20
#: How long a read goes on starting steps.
READ_SECONDS: Final = 5.0
#: The rows of one step of a column of fixed width, and the most of one of texts. Measured on pylance 15.0.0 and a table of
#: 10,000,000 rows, a 32-bit number: 50 ms in steps of 262,144 rows, 270 ms in steps of 32,768.
STEP_ROWS: Final = 262_144
TEXT_ROWS: Final = CHUNK_ROWS
#: How many texts Lance decodes at once: the largest number tried that reads a table with a run of long ones in under 100 MiB.
#: Measured 2026-12-26 on pylance 15.0.0 where malloc gives freed memory back at once, 40,000 texts of which 300 together are
#: a million characters: 15 MiB 8 at once, 20 MiB 16, 36 MiB 32, 67 MiB 64, 128 MiB 128, 291 MiB 4,096; with batches decoded
#: ahead, 128 MiB at 32 with four, so none are. A batch costs some 30 microseconds: 10,000,000 titles take 33, 16, 8.3, 4.6,
#: 3.2 and 0.5 s, and as many names of topics 19, 8.9, 4.5, 2.4 and 0.5 s without the 128.
TEXTS_AT_ONCE: Final = 64
#: What the texts of one step are to take on disk, by the table's average.
STEP_BYTES: Final = 1 << 19
#: The most rows of a table a column of names is read at, and the most of one of the places they are read at, spread evenly
#: over the table: 256 places or more, since rows often lie in the order of what is counted.
NAMES_ROWS: Final = 2_097_152
PLACE_ROWS: Final = 8_192
#: The most characters of a text it is counted and named by.
NAME_CHARS: Final = 200
#: The most rows of a selection that are read, and how many at a time: 65,536 named by their row ids took 180 to 230 ms of
#: 10,000,000 rows, asked for together or so (pylance 15.0.0).
SELECTED_ROWS: Final = 65_536
SELECTED_STEP_ROWS: Final = 8_192
#: How many equal steps a number's range is cut into, and how many categories are named.
STEPS: Final = 32
CATEGORIES: Final = 50

#: A bound that left something out: the rows a selection, or a table's names, are read at, the bytes a read holds, the seconds it goes on.
type Bound = Literal["rows", "bytes", "seconds"]


class Distribution(BaseModel):
    """How a column's values are spread. ``counts``, ``others`` and ``missing`` add up to ``read``; ``read`` and ``gone``
    to ``rows``, unless a bound (``cut``) left rows out.

    Attributes:
        column: The column.
        kind: Whether it is counted over a number's range or by category.
        whole: Whether the column holds whole numbers, so that a step up to 8 ends with 7. The column's type says it: the
            edges of another's steps may be whole too.
        edges: A number's steps: one more than ``counts``, each step from its edge up to the next, the last with both, and
            none where no row holds a number. Numbers and edges are 64-bit floats: whole ones past 2^53 are rounded, and two
            edges there may be one number.
        least: The least number read, and ``greatest`` the greatest; None where none was.
        categories: The categories counted, the most frequent first, a value as text. A text is counted by its first
            :data:`NAME_CHARS` characters and named by them alone, so two that begin alike that far are one category.
        counts: How many values lie in each step, or are each category.
        others: The values in no step or category counted here.
        missing: The rows with no value (a null, or a number that is not finite).
        read: The rows counted.
        rows: The rows asked of: the table's, or the selection's.
        gone: The selected rows that were looked for and the table does not hold.
        cut: Each bound that left rows out, neither read nor looked for.
    """

    model_config = ConfigDict(frozen=True)

    column: str
    kind: Literal["number", "category"]
    whole: bool = False
    edges: tuple[FiniteFloat, ...] = Field(default=(), max_length=STEPS + 1)
    least: FiniteFloat | None = None
    greatest: FiniteFloat | None = None
    categories: tuple[Annotated[str, StringConstraints(max_length=NAME_CHARS)], ...] = Field(default=(), max_length=CATEGORIES)
    counts: tuple[int, ...]
    others: int
    missing: int
    read: int
    rows: int
    gone: int = 0
    cut: tuple[Bound, ...] = ()

    @model_validator(mode="after")
    def _is_steps(self) -> Self:
        """One an app is handed back (``like``) is as one this library made."""
        if len(self.edges) == 1 or any(low > high for low, high in itertools.pairwise(self.edges)):
            raise ValueError("the edges of a distribution's steps are two numbers or more, none less than the one before")
        return self


class _Column(BaseModel):
    """The column a distribution is of, and how a step of it is read."""

    model_config = ConfigDict(frozen=True)

    name: str
    number: bool
    whole: bool
    text: bool


def over_table(ds: lance.LanceDataset, column: str, reads: Reads, *, like: Distribution | None, grouped: bool, check: Callable[[], None]) -> Distribution:
    """The distribution of ``column`` over every live row of ``ds``, or over as many as the bounds admit."""
    of = _column(ds, column, grouped, like)
    fragments = {fragment.fragment_id: fragment for fragment in ds.get_fragments()}
    live = {at: live_rows(fragment) for at, fragment in fragments.items()}
    rows = sum(live.values())

    def scan(span: Span, options: dict[str, Any]) -> pa.Table:
        return reads.scan(fragments[span.fragment], offset=span.start, limit=span.end - span.start, **options)

    check()
    size, options = (_step_of_texts(ds, column, TEXT_ROWS), _short(column)) if of.text else (STEP_ROWS, _whole(column))
    sampled = of.text and rows > NAMES_ROWS
    steps = _places(live, min(size, PLACE_ROWS)) if sampled else _spans(live, size)
    held, bound = _read(of, (scan(steps[at], options) for at in _spread(len(steps))), len(steps), check)
    return _counted(of, held, like, rows=rows, cut=(("rows",) if sampled else ()) + bound)


def _spans(live: dict[int, int], size: int) -> list[Span]:
    """Every row of fragments of ``live`` rows, ``size`` at a time."""
    return [Span(fragment=at, start=start, end=min(start + size, rows)) for at, rows in live.items() for start in range(0, rows, size)]


def _places(live: dict[int, int], size: int) -> list[Span]:
    """:data:`NAMES_ROWS` rows of fragments of ``live`` rows, which hold more, in places of ``size`` whose beginnings are as far
    apart as each other over the whole table; a place across fragments is a span of each."""
    rows, many = sum(live.values()), NAMES_ROWS // size
    spans, before, place = list[Span](), 0, 0
    for at, held in live.items():
        while held and place < many and (start := place * rows // many) < before + held:
            spans.append(Span(fragment=at, start=max(start - before, 0), end=min(start + size - before, held)))
            if start + size > before + held:
                break
            place += 1
        before += held
    return spans


def over_rows(
    ds: lance.LanceDataset,
    column: str,
    rowids: Sequence[int],
    reads: Reads,
    *,
    of_rows: int | None,
    like: Distribution | None,
    grouped: bool,
    check: Callable[[], None],
) -> Distribution:
    """The distribution of ``column`` over the rows ``rowids`` name, each once, or over as many as the bounds admit;
    ``of_rows`` is how many they were picked from, where they are not all."""
    of = _column(ds, column, grouped, like)
    asked = _named(rowids)
    selected = len(asked) if of_rows is None else of_rows
    if selected < len(asked):
        raise RangeError(f"{len(asked):,} rows cannot be picked from a selection of {selected:,}")
    chosen = asked if len(asked) <= SELECTED_ROWS else asked[(np.arange(SELECTED_ROWS, dtype=np.int64) * len(asked)) // SELECTED_ROWS]

    def scan(ids: np.ndarray, options: dict[str, Any]) -> pa.Table:
        return reads.scan(ds, filter=f"_rowid IN ({', '.join(map(str, ids.tolist()))})", fragment_readahead=1, **options)

    check()
    size, options = (_step_of_texts(ds, column, SELECTED_STEP_ROWS), _short(column)) if of.text else (SELECTED_STEP_ROWS, _whole(column))
    steps = [chosen[start : start + size] for start in range(0, len(chosen), size)]
    order = _spread(len(steps))
    held, bound = _read(of, (scan(steps[at], options) for at in order), len(steps), check)
    looked_for = sum(len(steps[at]) for at in order[: len(held)])
    return _counted(of, held, like, rows=selected, looked_for=looked_for, cut=((("rows",) if len(chosen) < selected else ()) + bound))


def _named(rowids: Sequence[int]) -> np.ndarray:
    """The different rows ``rowids`` name, in order.

    Raises:
        RangeError: One is no whole number from 0 to 2^64-1, what a row id is.
    """
    try:
        return np.unique(np.fromiter((operator.index(row) for row in rowids), np.uint64))
    except (TypeError, OverflowError) as exc:
        raise RangeError("a row id is a whole number from 0 to 2^64-1") from exc


def _read(of: _Column, steps: Iterator[pa.Table], many: int, check: Callable[[], None]) -> tuple[list[pa.Table], tuple[Bound, ...]]:
    """What the first of ``many`` ``steps`` hold, a text's as each distinct one and how many hold it, and the bound that
    left the rest out."""
    held: list[pa.Table] = []
    taken, until = 0, time.monotonic() + READ_SECONDS
    while len(held) < many:
        if held and taken >= (READ_BYTES if of.number else NAMES_BYTES):
            return held, ("bytes",)
        if held and time.monotonic() >= until:
            return held, ("seconds",)
        check()
        step = next(steps)
        held.append(step if of.number else _tallied(step.column(of.name)))
        taken += held[-1].nbytes
    check()
    return held, ()


def _whole(column: str) -> dict[str, Any]:
    return {"columns": [column]}


def _short(column: str) -> dict[str, Any]:
    return {"columns": {column: f"left(CAST(`{column}` AS STRING), {NAME_CHARS})"}, "batch_size": TEXTS_AT_ONCE, "batch_readahead": 1}


def _step_of_texts(ds: lance.LanceDataset, column: str, most: int) -> int:
    """How many rows a step of the texts of ``column`` asks for, ``most`` at the most."""
    # pylance 15.0.0 annotates `fields` as one FieldStatistics; it is a list of them, one per field id (measured).
    held = {stat.id: stat.bytes_on_disk for stat in cast("list[FieldStatistics]", ds.stats.data_stats().fields)}
    on_disk = next(held.get(field.id(), 0) for field in ds.lance_schema.fields() if field.name() == column)
    return min(most, max(TEXTS_AT_ONCE, STEP_BYTES * ds.count_rows() // max(1, on_disk)))


def _column(ds: lance.LanceDataset, column: str, grouped: bool, like: Distribution | None) -> _Column:
    if column not in ds.schema.names:
        raise SpaceError(f"the table has no column {column!r}")
    kind = ds.schema.field(column).type
    named = kind.value_type if pa.types.is_dictionary(kind) else kind
    text = pa.types.is_string(named) or pa.types.is_large_string(named) or pa.types.is_string_view(named)
    counted = pa.types.is_integer(kind) or pa.types.is_floating(kind) or pa.types.is_decimal(kind)
    if not (text or counted or pa.types.is_boolean(kind)):
        raise SpaceError(f"{column!r} holds {kind}, whose values are neither numbers nor names")
    if text and "`" in column:
        raise SpaceError(f"{column!r} cannot be read: Lance's expressions name no column with a backtick in its name")
    number = counted and not grouped
    of = _Column(name=column, number=number, whole=number and pa.types.is_integer(kind), text=text)
    if like is not None and (like.column, like.kind) != (column, "number" if of.number else "category"):
        raise SpaceError(f"a distribution of {column!r} is counted like another of it, not like one of {like.column!r} by {like.kind}")
    return of


def _spread(blocks: int) -> list[int]:
    """The numbers up to ``blocks`` in the order of their bits reversed: 0, the middle, the quarters, and so on, so the
    first of them, however many are taken, are spread over all."""
    width = max(1, (blocks - 1).bit_length())
    return sorted(range(blocks), key=lambda at: int(f"{at:0{width}b}"[::-1], 2))


def _counted(of: _Column, held: list[pa.Table], like: Distribution | None, *, rows: int, looked_for: int | None = None, cut: tuple[Bound, ...]) -> Distribution:
    found = _numbers(of, held, like, rows) if of.number else _names(of.name, held, like, rows)
    return found.model_copy(update={"gone": 0 if looked_for is None else looked_for - found.read, "cut": cut})


def _numbers(of: _Column, held: list[pa.Table], like: Distribution | None, rows: int) -> Distribution:
    # A step at a time as 64-bit floats, so what is held is the values as the table holds them.
    extent, read, known = [], 0, 0
    for part in held:
        exact = _finite(part.column(of.name))
        read, known = read + part.num_rows, known + len(exact)
        extent += [float(exact.min()), float(exact.max())] if len(exact) else []
    edges = np.asarray(like.edges) if like is not None else _steps(min(extent), max(extent), whole=of.whole) if extent else np.zeros(0)
    counts = np.zeros(max(0, len(edges) - 1), dtype=np.int64)
    if len(edges):
        for part in held:
            counts += np.histogram(_finite(part.column(of.name)), edges)[0]
    return Distribution(
        column=of.name,
        kind="number",
        whole=of.whole,
        edges=tuple(edges.tolist()),
        least=min(extent, default=None),
        greatest=max(extent, default=None),
        counts=tuple(counts.tolist()),
        others=known - int(counts.sum()),
        missing=read - known,
        read=read,
        rows=rows,
    )


def _finite(values: pa.ChunkedArray) -> np.ndarray:
    exact = values.drop_null().cast(pa.float64(), safe=False).to_numpy()
    return exact[np.isfinite(exact)]


def _steps(low: float, high: float, *, whole: bool) -> np.ndarray:
    """The edges of :data:`STEPS` equal steps from ``low`` to ``high``. Whole numbers get steps of whole numbers, so that no
    step holds more of them than the next by where its edges fall; one number alone is one step from it to itself."""
    if whole:
        width = np.ceil((high - low + 1) / STEPS)
        return low + width * np.arange(np.ceil((high - low + 1) / width) + 1)
    if low == high:
        return np.array([low, high])
    # Halved where the range itself is more than a float holds.
    return np.linspace(low, high, STEPS + 1) if high - low < np.inf else np.linspace(low / 2, high / 2, STEPS + 1) * 2


def _tallied(values: pa.ChunkedArray) -> pa.Table:
    """Each distinct value of ``values`` as text, a null among them, and how many hold it."""
    tally = pc.call_function("value_counts", [values.cast(pa.string())])
    return pa.table({"name": tally.field("values"), "count": tally.field("counts")})


def _names(column: str, held: list[pa.Table], like: Distribution | None, rows: int) -> Distribution:
    none = pa.table({"name": pa.array([], pa.string()), "count": pa.array([], pa.int64())})
    found = pa.concat_tables([none, *held]).group_by("name").aggregate([("count", "sum")]).rename_columns({"count_sum": "count"})
    read = pc.call_function("sum", [found.column("count")]).as_py() or 0
    found = found.filter(pc.call_function("is_valid", [found.column("name")]))
    valued = pc.call_function("sum", [found.column("count")]).as_py() or 0
    if like is None and found.num_rows == 0:
        named = found
    elif like is None:
        # The most frequent picked by Arrow: a column of titles holds millions of them.
        most = pc.SelectKOptions(CATEGORIES, [("count", "descending"), ("name", "ascending")])
        named = found.take(pc.call_function("select_k_unstable", [found], most))
    else:
        named = found.filter(pc.call_function("is_in", [found.column("name")], pc.SetLookupOptions(pa.array(like.categories, pa.string()))))
    counted = dict(zip(named.column("name").to_pylist(), named.column("count").to_pylist(), strict=True))
    categories = tuple(counted) if like is None else like.categories
    counts = tuple(counted.get(name, 0) for name in categories)
    return Distribution(
        column=column,
        kind="category",
        categories=categories,
        counts=counts,
        others=valued - sum(counts),
        missing=read - valued,
        read=read,
        rows=rows,
    )
