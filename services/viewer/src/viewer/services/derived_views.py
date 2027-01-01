"""The Atlas, Graph and Tree of a table nobody stamped, drawn from the columns a person picked.

A table with no workbench descriptor still answers three questions once a person names its columns: where each row sits
on a map (two numeric columns, or one vector column projected to two dimensions), how its rows link (an edge table's
from and to, or a self-referencing id and points-to), and how they nest (an id and a parent, or one path). The person
picks; the viewer reads, and nothing is written to the source and no index is built.

Every read here is bounded and says what it cut:

- **Rows.** A table larger than the read's cap is read as an evenly spaced sample: the row at every ``total / cap``-th
  position, through Lance's random read (``LanceDataset.take``, `lance_docs/lance/guide/read_and_write.md` § Random
  read), so the same version always gives the same sample. A table within the cap is read whole.
- **Bytes.** Every text cell is cut in the read's own projection (``left``, as the plain rows read it): a key at
  :data:`KEY_CHARS`, a path at :data:`PATH_CHARS`, a label at :data:`LABEL_CHARS`; a vector column is read only for the
  sampled rows, and the sample shrinks so the vectors and their copies stay within :data:`VECTOR_BYTES`.
- **Time.** A read stops between chunks once :data:`DEADLINE_SECONDS` have passed and says so; work on what was read
  stops at the same deadline, and a build nobody waits for any more stops at its next check (:class:`Budget`).
- **Shape.** The graph keeps the heaviest edges and the best-connected nodes, the tree the largest branches to a depth
  of :data:`TREE_DEPTH`, and each reports what it left out.
- **Numbers.** A non-finite weight, size or position is left out and counted; every JSON answer is strict
  (:func:`strict_json`).

A node is named by a typed key (:func:`_keys`: ``i:7`` for an integer column's 7, ``s:7`` for a text column's "7"), and
the rows a node stands for are decided by the same code that counted them: :func:`graph_members` and
:func:`tree_members` repeat the derivation's own read and keep the rows its definition puts under the node, so the count
beside a node and the rows listed for it are the same rows.

Column names come from the request: each is looked up in the table's schema (:func:`picked`) before anything is read,
and a read names columns only through the one quoting the plain rows use (`plain_rows.quote_column`). The 2-D projection
of a vector column is a principal component analysis: numpy's LAPACK ``eigh`` on the sample's covariance, deterministic.
"""

from __future__ import annotations

import json
import math
import threading
import time
from collections import defaultdict
from collections.abc import Callable, Mapping
from enum import StrEnum
from typing import Annotated, Any, Final, Protocol

import lance
import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
from pydantic import AwareDatetime, BaseModel, Field

from viewer.core.config import DERIVED_BUILD_BYTES
from viewer.services.plain_rows import MAX_OFFSET, MAX_PAGE, ROW_ID, ColumnView, cut_text
from workbench.arrow_answers import arrow_body, dictionary_encoded, part
from workbench.arrow_ipc import decode_arrow_body, encode_arrow_stream
from workbench.exceptions import ServiceUnavailableError, ValidationError
from workbench.lancekit import read_summary
from workbench.lancekit.answers import compacted
from workbench.lancekit.cell_kinds import ColumnKind, plain_values, value_type
from workbench.lancekit.cells import LONG_ROW, as_it_is, read_rows, row_bytes, shorter, size_in_words
from workbench.lancekit.introspect import committed_at
from workbench.lancekit.read_at import VersionAt
from workbench.lancekit.read_summary import answered, columns_read, read_apart
from workbench.lancekit.row_filters import quote_column


#: How long a derived read may take, reading and working on what it read.
DEADLINE_SECONDS: Final = 15.0
#: How many rows one take reads at most, between which the deadline is checked; the first take reads
#: :data:`FIRST_CHUNK_ROWS`, a few decoded at a time, and each later one as many rows as :data:`CHUNK_BYTES` holds at the
#: widths decoded so far. Those of a chunk are decoded together, so what no bound here holds is long cells that lie together
#: past the first rows of a table whose cells are else short.
CHUNK_ROWS: Final = 100_000
FIRST_CHUNK_ROWS: Final = 2_000
#: How many rows a chunk reads of texts that are long on average, each asked for alone.
LONG_CHUNK_ROWS: Final = 64
CHUNK_BYTES: Final = 16 * 1024 * 1024
#: The most bytes of values one derived read holds (Arrow's own measure of what it took); the read stops there, says so,
#: and works on what it took. With ``VIEWER_DERIVED_BUILDS`` reads at once, this is what bounds a build's memory.
READ_BYTES: Final = 96 * 1024 * 1024
#: How many rows a loop over rows handles between two checks of the deadline.
CHECK_EVERY: Final = 50_000
#: The most points an atlas draws; a larger table is sampled.
ATLAS_POINTS: Final = 20_000
#: The most bytes a vector sample may take: the column as read, its float64 copy and the centred copy.
VECTOR_BYTES: Final = 64 * 1024 * 1024
#: The widest vector projected: the covariance is ``dim * dim``.
VECTOR_MAX_DIM: Final = 2048
#: How much of a label travels with a point or a node.
LABEL_CHARS: Final = 120
#: How much of an id or a reference a read takes; a longer one is cut there, and counted.
KEY_CHARS: Final = 256
#: How much of a path a read takes, and of each of its levels; a longer one is cut there, and counted.
PATH_CHARS: Final = 2048
SEGMENT_CHARS: Final = 120
#: The most categories a colour keeps; the rest are one "other".
MAX_CATEGORIES: Final = 48
#: A numeric colour column with at most this many distinct values is coloured as categories.
CATEGORY_LIKE: Final = 24
#: The most bytes of keys a graph's and a parent tree's structure takes, ids, references and a graph's relations
#: together as typed text (an id ``7`` is ``i:7``), the read thinned evenly to fit (every n-th row): each is hashed and grouped by Arrow
#: in copies of it, so 96 MB of read 256-character ids peaked a graph at +597 MiB and a parent tree at +353. Measured
#: 2026-12-07 at this bound, thinned: a graph of 256-character ids +215 MiB, an edge graph of the 1,000,000 rows it reads
#: at most, of 60-level paths' rows' ids, +301, a parent tree of 256-character ids +150 and of 400,000 short ids +249.
KEY_BYTES: Final = 32 * 1024 * 1024
#: How many rows an edge graph and a path tree read at most: their rows are grouped by Arrow.
STRUCTURE_ROWS: Final = 1_000_000
#: How many rows a self-referencing graph and a parent tree read at most: each of their rows is a node walked in Python
#: (measured on a 3,000,000-row table: 400,000 rows a second and about 550 MB per million).
NODE_ROWS: Final = 400_000
#: The most edges and nodes a graph answers.
GRAPH_EDGES: Final = 3_000
GRAPH_NODES: Final = 1_500
#: The most neighbours one expansion of a node adds, and the most nodes one ask for rows names.
GRAPH_EXPANSION: Final = 100
#: The most nodes a tree answers, the most children one node shows, and the deepest it goes.
TREE_NODES: Final = 2_000
TREE_CHILDREN: Final = 40
TREE_DEPTH: Final = 16
#: How many rows a table's profile, and a set-up's check, is read from.
PROFILE_ROWS: Final = 2_000
#: How many distinct values a profile counts before it says "at least".
PROFILE_DISTINCT: Final = 1_000
#: How many key columns a profile compares with each other for references (the comparison is pairwise).
PROFILE_KEY_COLUMNS: Final = 16
#: The largest answer a derived read returns; the bounds above keep every answer well under it.
ANSWER_BYTES: Final = 16 * 1024 * 1024
#: The separators a path column is recognised by, in the order a tie is broken.
SEPARATORS: Final = ("/", " > ", ">", "\\", ".", ":", "|")

_NUMERIC: Final = frozenset({ColumnKind.INTEGER, ColumnKind.FLOAT, ColumnKind.DECIMAL})
_KEYS: Final = frozenset({ColumnKind.TEXT, ColumnKind.INTEGER})
_LABELS: Final = frozenset(
    {ColumnKind.TEXT, ColumnKind.INTEGER, ColumnKind.FLOAT, ColumnKind.DECIMAL, ColumnKind.BOOLEAN, ColumnKind.DATE, ColumnKind.TIMESTAMP}
)
_GROUPS: Final = frozenset({ColumnKind.TEXT, ColumnKind.INTEGER, ColumnKind.BOOLEAN})
_COLOURS: Final = frozenset({ColumnKind.TEXT, ColumnKind.BOOLEAN, *_NUMERIC})
#: The kinds a profile reads values of: what a set-up's suggestions weigh.
_PROFILED: Final = frozenset({ColumnKind.TEXT, ColumnKind.BOOLEAN, *_NUMERIC})


class Abandoned(Exception):
    """Nobody waits for this build any more: it stops, and nothing is kept."""


#: The share of the deadline a read may take; the rest is for the work on what it read.
READ_SHARE: Final = 2 / 3
#: The clock every derived read's budget is measured on.
clock: Callable[[], float] = time.monotonic


class Budget:
    """A derived read's deadline, the part of it the read may take, and whether anyone still waits for it."""

    def __init__(self, deadline: float, cancelled: threading.Event | None = None, *, read_until: float | None = None) -> None:
        self.deadline = deadline
        self.read_until = deadline if read_until is None else read_until
        self.cancelled = cancelled or threading.Event()

    def expired(self) -> bool:
        return clock() > self.deadline

    def reading_expired(self) -> bool:
        return clock() > self.read_until

    def check(self) -> None:
        """Stop here when nobody waits, or the deadline passed while working on what was read.

        Raises:
            Abandoned: Every caller went away.
            ServiceUnavailableError: The work took longer than :data:`DEADLINE_SECONDS`.
        """
        if self.cancelled.is_set():
            raise Abandoned
        if self.expired():
            raise ServiceUnavailableError(f"this view took longer than {DEADLINE_SECONDS:g} s to draw; pick columns over fewer rows")


def budget(cancelled: threading.Event | None = None) -> Budget:
    """A derived read's budget from now: :data:`DEADLINE_SECONDS`, the read stopping at :data:`READ_SHARE` of it."""
    now = clock()
    return Budget(now + DEADLINE_SECONDS, cancelled, read_until=now + DEADLINE_SECONDS * READ_SHARE)


class ReadExtent(BaseModel):
    """How much of the table a derived read saw."""

    #: The table's rows at the version read.
    total: int
    #: The rows the read took.
    read: int
    #: The rows were an evenly spaced sample, not the whole table.
    sampled: bool
    #: Why the read stopped before its sample was complete (the deadline), or ``None``.
    cut: str | None = None


def picked(columns: list[ColumnView], name: str, kinds: frozenset[ColumnKind], role: str) -> ColumnView:
    """The column ``name`` names, checked against the table's schema and the kinds ``role`` reads.

    Raises:
        ValidationError: The table has no such column, or it holds values ``role`` cannot read.
    """
    found = next((c for c in columns if c.name == name), None)
    if found is None:
        raise ValidationError(f"the table has no column {name!r} for the {role}")
    if found.kind not in kinds:
        wanted = ", ".join(sorted(k.value for k in kinds))
        raise ValidationError(f"column {name!r} holds {found.kind} values; the {role} reads {wanted}")
    return found


def _apart(**roles: ColumnView | None) -> None:
    """Refuse one column picked for two roles that must differ (x and y, from and to, id and parent).

    Raises:
        ValidationError: Two of ``roles`` name the same column.
    """
    named = [(role, column.name) for role, column in roles.items() if column is not None]
    for i, (role, name) in enumerate(named):
        for other, again in named[i + 1 :]:
            if name == again:
                raise ValidationError(f"the {role} and the {other} must be different columns; both name {name!r}")


class _Text(str):
    """A text column a read takes, by its quoted name, cut to one more than ``chars`` once it is read, so that what its cells
    hold decoded is known and a cut one says so."""

    chars: int

    def __new__(cls, quoted: str, chars: int) -> _Text:
        made = super().__new__(cls, quoted)
        made.chars = chars
        return made


def _read_as(column: ColumnView, chars: int | None = None) -> str:
    """What a read takes of ``column``: a text cell cut to one more than ``chars`` (:class:`_Text`; a dictionary's name by
    Lance), anything else whole; the name quoted by the plain rows' one quoting."""
    quoted = quote_column(column.name)
    if chars is None or column.kind is not ColumnKind.TEXT:
        return quoted
    if column.arrow_type.startswith("dictionary<"):
        return cut_text(quoted, chars + 1, dictionary=True)
    return _Text(quoted, chars)


def _texts_cut(read: pa.Table, projection: Mapping[str, str]) -> pa.Table:
    """``read`` with each :class:`_Text` of ``projection`` cut, in buffers of its own where a cell was longer than its cut."""
    longer = False
    for name, said in projection.items():
        if not isinstance(said, _Text):
            continue
        column = read.column(name)
        if (_call("max", _call("binary_length", column)).as_py() or 0) > said.chars:
            read = read.set_column(read.schema.get_field_index(name), name, shorter(column, said.chars + 1))
            longer = True
    return compacted(read) if longer else read


def _take(ds: lance.LanceDataset, positions: list[int], projection: Mapping[str, str]) -> pa.Table:
    """One chunk of a spread read: the rows at ``positions``, through ``projection``."""
    columns_read(projection)
    return read_apart("take", ds, lambda: ds.take(positions, columns=dict(projection)))


def _chunk(ds: lance.LanceDataset, positions: list[int], projection: Mapping[str, str], *, few: bool) -> tuple[pa.Table, int]:
    """One chunk's rows with their texts cut, and the bytes they took decoded, a ``few`` rows at a time where their cells may be
    long (`workbench.lancekit.cells`)."""
    if not few:
        read = _take(ds, positions, projection)
        return _texts_cut(read, projection), read.nbytes
    decoded = 0
    # What each text took before Lance cut it, which its cut cell no longer tells.
    whole = {f"_octets_{at}": f"octet_length({said})" for at, said in enumerate(said for said in projection.values() if isinstance(said, _Text))}

    def cut_cells(read: pa.Table) -> pa.Table:
        nonlocal decoded
        decoded += read.nbytes + sum(_call("sum", read.column(name)).as_py() or 0 for name in whole)
        return _texts_cut(read, projection)

    ids = _take(ds, positions, {ROW_ID: ROW_ID}).column(ROW_ID)
    read = read_rows(ds, {name: said for name, said in projection.items() if name != ROW_ID} | whole, cut_cells, ids)
    return read.drop_columns(list(whole)), decoded


def read_spread(
    ds: lance.LanceDataset, projection: dict[str, str], cap: int, *, within: Budget, held: int = 0, limit: int | None = None, begun: bool = False
) -> tuple[pa.Table, ReadExtent]:
    """``projection`` and the row id of at most ``cap`` rows of ``ds``: all of them when the table holds no more, else the
    rows at evenly spaced positions, read a chunk at a time while ``within`` allows.

    ``held`` is what the build holds before this read: it counts against :data:`READ_BYTES`, or ``limit`` where that is
    lower, so several tables read for one build share one byte budget. Where an earlier read of the build read any row
    (``begun``), a deadline cuts this one rather than refusing it.

    Raises:
        Abandoned: Nobody waits for the read any more.
        ServiceUnavailableError: The deadline passed before a single row was read.
    """
    bound = READ_BYTES if limit is None else min(READ_BYTES, limit)
    total = ds.count_rows()
    wanted = {**projection, ROW_ID: ROW_ID}
    positions = np.arange(total, dtype=np.int64) if total <= cap else (np.arange(cap, dtype=np.int64) * total) // cap
    texts = [name for name in ds.schema.names if any(isinstance(said, _Text) and said == as_it_is(name) for said in projection.values())]
    long = bool(texts) and row_bytes(ds, texts, asked=len(positions)) > LONG_ROW
    parts: list[pa.Table] = []
    cut: str | None = None
    start, own, decoded, step = 0, 0, 0, min(LONG_CHUNK_ROWS if long else FIRST_CHUNK_ROWS, CHUNK_ROWS)
    while start < len(positions):
        if within.cancelled.is_set():
            raise Abandoned
        if within.reading_expired():
            if not parts and not begun:
                raise ServiceUnavailableError(f"this table did not answer within {DEADLINE_SECONDS * READ_SHARE:g} s; try again")
            cut = f"the read stopped after {DEADLINE_SECONDS * READ_SHARE:g} s"
            read_summary.cut("deadline of a read", f"{DEADLINE_SECONDS * READ_SHARE:g} s")
            break
        if held + own >= bound:
            cut = f"the read stopped at {size_in_words(bound)} of values"
            read_summary.cut("values one read holds", size_in_words(bound))
            break
        part, took = _chunk(ds, positions[start : start + step].tolist(), wanted, few=bool(texts) and (long or not parts))
        decoded += took
        if held + own + part.nbytes > bound:
            # A read holds its bound, not its bound and one chunk: the longest start of the chunk that fits, copied so the
            # rest of it is freed.
            part = compacted(part.slice(0, _fitting(part, bound - held - own)))
            cut = f"the read stopped at {size_in_words(bound)} of values"
            read_summary.cut("values one read holds", size_in_words(bound))
        parts.append(part)
        start += step
        own += part.nbytes
        if cut is not None:
            break
        rows = max(1, sum(p.num_rows for p in parts))
        step = max(
            1, min(CHUNK_ROWS, CHUNK_BYTES // max(1, decoded // rows), (bound - held - own) // max(1, own // rows) + 1, LONG_CHUNK_ROWS if long else CHUNK_ROWS)
        )
    if cut is None and total > len(positions):
        read_summary.cut("rows of a sample", f"{cap:,} of {total:,}")
    table = _plain(pa.concat_tables(parts) if parts else _take(ds, [], wanted))
    return table, ReadExtent(total=total, read=table.num_rows, sampled=total > len(positions) or cut is not None, cut=cut)


def _fitting(part: pa.Table, room: int) -> int:
    """How many of ``part``'s first rows fit ``room`` bytes of values, by what those rows themselves hold (a slice's
    ``nbytes`` counts only the rows it shows), whatever the widths of the rows after them."""
    low, high = 0, part.num_rows
    while low < high:
        middle = (low + high + 1) // 2
        if part.slice(0, middle).nbytes <= room:
            low = middle
        else:
            high = middle - 1
    return low


def _plain(table: pa.Table) -> pa.Table:
    """``table`` with each column's values as Arrow's kernels and numpy take them (`workbench.lancekit.cell_kinds`)."""
    return pa.table({field.name: plain_values(table.column(field.name), field) for field in table.schema})


def _call(name: str, *args: object, options: pc.FunctionOptions | None = None) -> Any:
    """Arrow compute kernel ``name`` on ``args``: the kernels pyarrow generates at import have no static names, so
    they are called by name."""
    return pc.call_function(name, list(args), options)


def _count(mask: object) -> int:
    """How many values of a boolean array are true."""
    return int(_call("sum", mask).as_py() or 0)


def _column(table: pa.Table, name: str) -> pa.Array:
    return table.column(name).combine_chunks()


def _number(column: pa.Array) -> pa.Array:
    """``column`` as doubles, a whole number past 2^53 as the nearest one: where it is drawn, no digit of it is lost to sight."""
    return pc.cast(column, pa.float64(), safe=False)


def _text(column: pa.Array, chars: int = LABEL_CHARS) -> pa.Array:
    """``column`` as text, each value cut to ``chars``."""
    return _call("utf8_slice_codeunits", column.cast(pa.string()), options=pc.SliceOptions(0, chars))


def _keys(column: pa.Array, kind: ColumnKind) -> tuple[pa.Array, int]:
    """A node's typed key for each value of an id or reference column (``i:7`` for an integer, ``s:7`` for text, so
    the two never meet), and how many text values were cut at :data:`KEY_CHARS`."""
    text = column.cast(pa.string())
    clipped = 0
    if kind is ColumnKind.TEXT:
        clipped = _count(_call("greater", _call("utf8_length", text), pa.scalar(KEY_CHARS)))
        text = _text(text, KEY_CHARS)
    prefix = "i:" if kind is ColumnKind.INTEGER else "s:"
    return _call("binary_join_element_wise", pa.scalar(prefix), text, pa.scalar("")), clipped


def _ordinal(n: int) -> str:
    """``n`` as a person counts it: 2nd, 3rd, 11th, 21st."""
    tail = "th" if 10 <= n % 100 <= 20 else {1: "st", 2: "nd", 3: "rd"}.get(n % 10, "th")
    return f"{n:,}{tail}"


def _thinned(table: pa.Table, extent: ReadExtent, step: int, held: str) -> tuple[pa.Table, ReadExtent]:
    """``table``'s every ``step``-th row from its first, and its extent saying which bound (``held``, what a structure
    holds at most) thinned it: rows left out evenly, never a run of them, of the structure and of every node's rows
    alike."""
    if step == 1:
        return table, extent
    read_summary.cut("keys a structure holds", f"every {_ordinal(step)} row read kept")
    # Taken a batch at a time: Arrow's take over a whole chunked table joins its chunks into one copy first.
    batches, at = [], 0
    for batch in table.to_batches():
        first = -at % step
        batches.append(batch.take(pa.array(np.arange(first, batch.num_rows, step))))
        at += batch.num_rows
    kept = pa.Table.from_batches(batches, schema=table.schema)
    return kept, extent.model_copy(update={"read": kept.num_rows, "sampled": True, "cut": f"{held}, so every {_ordinal(step)} row read was kept"})


def _within_keys(table: pa.Table, extent: ReadExtent, names: tuple[str, ...], held: str) -> tuple[pa.Table, ReadExtent]:
    """``table`` thinned evenly (:func:`_thinned`) to the fewest rows left out whose keys in the columns ``names`` hold
    at most :data:`KEY_BYTES` together. Every row's keys are measured first, from the read's own columns, so no key is
    made for a row left out."""
    cost = np.zeros(table.num_rows, dtype=np.int64)
    for name in names:
        # A key is its value as text and its two-character type (:func:`_keys`); a relation is counted alike.
        cost += _call("binary_length", table.column(name).cast(pa.string())).fill_null(-2).to_numpy() + 2
    step = max(1, -(-int(cost.sum()) // KEY_BYTES))
    while int(cost[::step].sum()) > KEY_BYTES:
        step += 1
    return _thinned(table, extent, step, held)


def _shown(key: str) -> str:
    """A typed key as a person reads it."""
    return key[2:]


def _finite(values: pa.Array) -> pa.Array:
    """Whether each value is a finite number (a null is not)."""
    return _call("coalesce", _call("is_finite", _number(values)), pa.scalar(value=False))


def strict_json(model: BaseModel, *, exclude_none: bool = False) -> bytes:
    """``model`` as JSON a browser's parser reads: a non-finite number anywhere is a defect here, never ``NaN``.

    Raises:
        ValidationError: The answer is larger than :data:`ANSWER_BYTES`.
    """
    body = json.dumps(model.model_dump(mode="json", exclude_none=exclude_none), allow_nan=False, ensure_ascii=False).encode()
    return bounded(body)


def tree_json(tree: DerivedTree) -> bytes:
    """A tree as strict JSON: a node's absent ``id``, ``value`` or ``children`` left out, the diagnostics whole."""
    body = tree.model_dump(mode="json", exclude={"hierarchy"})
    body["hierarchy"] = tree.hierarchy.model_dump(mode="json", exclude_none=True)
    return bounded(json.dumps(body, allow_nan=False, ensure_ascii=False).encode())


def bounded(body: bytes) -> bytes:
    """``body``, or a refusal when it is larger than any answer here should be.

    Raises:
        ValidationError: ``body`` is larger than :data:`ANSWER_BYTES`.
    """
    if len(body) > ANSWER_BYTES:
        raise ValidationError(f"this view's answer would be larger than {size_in_words(ANSWER_BYTES)}; pick columns with shorter values")
    return body


class Picks(BaseModel):
    """What every set-up's read names besides its columns: the table version it reads (unset, the latest)."""

    version: VersionAt | None = None

    def cache_key(self) -> str:
        """The columns picked, as the answer is kept by: the version is the cache key's own part."""
        return self.model_dump_json(exclude_none=True, exclude={"version"})


# ── Atlas ────────────────────────────────────────────────────────────────────────────────────────────────────────────


class AtlasSpec(Picks):
    """What a person picked for an atlas: two numeric columns, or one vector column; a colour and a label."""

    x: str | None = Field(default=None, min_length=1, max_length=256)
    y: str | None = Field(default=None, min_length=1, max_length=256)
    vector: str | None = Field(default=None, min_length=1, max_length=256)
    color: str | None = Field(default=None, min_length=1, max_length=256)
    label: str | None = Field(default=None, min_length=1, max_length=256)


class ProjectionMethod(StrEnum):
    COLUMNS = "columns"
    PCA = "pca"


def _unit(values: np.ndarray) -> np.ndarray:
    """``values`` moved and scaled into ``[-1, 1]``, so a column of any magnitude survives float16 on the wire. Each end
    is halved before they are combined, so no sum or difference of two finite numbers overflows."""
    lo, hi = float(values.min()), float(values.max())
    middle = lo / 2 + hi / 2
    half = hi / 2 - lo / 2
    return (values - middle) / (half or 1.0)


def pca_2d(vectors: np.ndarray) -> tuple[np.ndarray, float]:
    """The first two principal components of ``vectors`` (one row per point) and the share of the variance they keep.

    The covariance's eigenvectors from numpy's ``eigh``; each component's sign is fixed so its largest loading is
    positive, which makes the map the same on every read of the same rows.
    """
    centred = vectors - vectors.mean(axis=0)
    eigenvalues, eigenvectors = np.linalg.eigh(centred.T @ centred)
    top = eigenvectors[:, ::-1][:, :2]
    if top.shape[1] < 2:
        top = np.pad(top, ((0, 0), (0, 2 - top.shape[1])))
    signs = np.sign(top[np.abs(top).argmax(axis=0), np.arange(2)])
    top = top * np.where(signs == 0, 1, signs)
    variance = float(eigenvalues.sum())
    kept = float(eigenvalues[::-1][:2].sum()) / variance if variance > 0 else 0.0
    return centred @ top, kept


def vector_cap(column: ColumnView, arrow_type: pa.DataType) -> int:
    """How many rows of a vector column an atlas reads: :data:`ATLAS_POINTS`, fewer where the vectors as read, their
    float64 copy and the centred copy would pass :data:`VECTOR_BYTES`."""
    item = arrow_type.value_type.bit_width // 8 if pa.types.is_fixed_size_list(arrow_type) else 8
    per_row = (column.dim or 1) * (item + 16)
    return max(1, min(ATLAS_POINTS, VECTOR_BYTES // per_row))


def _colour(column: pa.Array, kind: ColumnKind) -> tuple[pa.Array, str]:
    """A colour channel: categories as a dictionary (the :data:`MAX_CATEGORIES` most frequent, the rest "other"), or a
    number per point, a missing one NaN (drawn as no value)."""
    if pa.types.is_float16(column.type):  # of which Arrow counts no distinct values
        column = column.cast(pa.float32())
    if kind in _NUMERIC and len(column.drop_null().unique()) > CATEGORY_LIKE:
        numbers = _number(column)
        return _call("if_else", _finite(numbers), numbers, pa.scalar(math.nan)).cast(pa.float32()), "number"
    text = _text(column)
    counts = text.drop_null().value_counts().to_pylist()
    counts.sort(key=lambda c: (-c["counts"], c["values"]))
    kept = {c["values"] for c in counts[:MAX_CATEGORIES]}
    if len(counts) > MAX_CATEGORIES:
        common = _call("or_kleene", _call("is_in", text, options=pc.SetLookupOptions(value_set=pa.array(sorted(kept)))), text.is_null())
        text = _call("if_else", common, text, pa.scalar("other"))
    return _dictionary(text), "category"


def _dictionary(values: pa.Array) -> pa.Array:
    return pc.fill_null(values.cast(pa.string()), "").dictionary_encode().cast(pa.dictionary(pa.int32(), pa.string()))


def build_atlas(ds: lance.LanceDataset, columns: list[ColumnView], spec: AtlasSpec, *, within: Budget) -> bytes:
    """The points of ``spec`` as one Arrow IPC stream: float16 ``x`` and ``y`` scaled into ``[-1, 1]``, each point's
    ``rowid``, and a ``color`` channel and a ``label`` where picked. The schema's metadata says how much was read
    (``total``, ``read``, ``count``, ``sampled``, ``cut``), how many rows had no finite position (``dropped``), how the
    positions were made (``method``, and for a projection the ``variance`` it keeps) and how the colour reads.

    Raises:
        ValidationError: The pick names no position, both kinds of position, one column for both x and y, or a column
            the table lacks or cannot read for its role.
    """
    by_columns = spec.x is not None or spec.y is not None
    if (spec.vector is not None) == by_columns or (by_columns and (spec.x is None or spec.y is None)):
        raise ValidationError("an atlas is placed by two numeric columns (x and y) or by one vector column, not both")
    projection: dict[str, str] = {}
    cap = ATLAS_POINTS
    if spec.vector is not None:
        vector = picked(columns, spec.vector, frozenset({ColumnKind.VECTOR}), "position")
        dim = vector.dim or 0
        if dim < 2 or dim > VECTOR_MAX_DIM:
            raise ValidationError(f"column {vector.name!r} holds {dim}-value vectors; a projection reads 2 to {VECTOR_MAX_DIM}")
        cap = vector_cap(vector, value_type(ds.schema.field(vector.name)))
        projection["v"] = _read_as(vector)
    else:
        x = picked(columns, spec.x or "", _NUMERIC, "x position")
        y = picked(columns, spec.y or "", _NUMERIC, "y position")
        _apart(x=x, y=y)
        projection["x"], projection["y"] = _read_as(x), _read_as(y)
    colour = picked(columns, spec.color, _COLOURS, "colour") if spec.color else None
    label = picked(columns, spec.label, _LABELS, "label") if spec.label else None
    if colour is not None:
        projection["c"] = _read_as(colour, LABEL_CHARS)
    if label is not None:
        projection["l"] = _read_as(label, LABEL_CHARS)
    table, extent = read_spread(ds, projection, cap, within=within)
    within.check()

    if spec.vector is not None:
        # The rows that hold a vector: Arrow's flatten leaves a null one out of the values.
        table = table.filter(_column(table, "v").is_valid())
        cells = _column(table, "v")
        matrix = np.asarray(cells.flatten().to_numpy(zero_copy_only=False), dtype=np.float64).reshape(len(cells), cells.type.list_size)
        keep = np.isfinite(matrix).all(axis=1)
        table, matrix = table.filter(pa.array(keep)), matrix[keep]
        xy, variance = pca_2d(matrix) if len(matrix) else (np.zeros((0, 2)), 0.0)
        xs, ys, method = xy[:, 0], xy[:, 1], ProjectionMethod.PCA
    else:
        keep_mask = _call("and", _finite(_column(table, "x")), _finite(_column(table, "y")))
        table = table.filter(keep_mask)
        xs = _number(_column(table, "x")).to_numpy()
        ys = _number(_column(table, "y")).to_numpy()
        variance, method = math.nan, ProjectionMethod.COLUMNS
    within.check()

    if len(xs):
        xs, ys = _unit(np.asarray(xs)), _unit(np.asarray(ys))
    arrays: list[pa.Array] = [
        pa.array(np.asarray(xs, dtype=np.float16), pa.float16()),
        pa.array(np.asarray(ys, dtype=np.float16), pa.float16()),
        _column(table, ROW_ID).cast(pa.int64()),
    ]
    names = ["x", "y", "rowid"]
    metadata = {
        "count": str(table.num_rows),
        "total": str(extent.total),
        "read": str(extent.read),
        "dropped": str(extent.read - table.num_rows),
        "sampled": "true" if extent.sampled else "false",
        "method": method.value,
    }
    if extent.cut:
        metadata["cut"] = extent.cut
    if method is ProjectionMethod.PCA:
        metadata["variance"] = f"{variance:.4f}"
    if colour is not None:
        channel, colour_kind = _colour(_column(table, "c"), colour.kind)
        arrays.append(channel)
        names.append("color")
        metadata["color_kind"] = colour_kind
    if label is not None:
        arrays.append(_dictionary(_text(_column(table, "l"))))
        names.append("label")
    schema = pa.schema([pa.field(n, a.type) for n, a in zip(names, arrays, strict=True)], metadata=metadata)
    points = pa.table(arrays, schema=schema)
    answered(points.num_rows)
    return bounded(encode_arrow_stream(points))


# ── Graph ────────────────────────────────────────────────────────────────────────────────────────────────────────────


class GraphShape(StrEnum):
    #: Each row is an edge: from, to.
    EDGES = "edges"
    #: Each row is a node with an id, pointing at another row's id.
    SELF = "self"


class GraphSpec(Picks):
    """What a person picked for a graph."""

    shape: GraphShape
    #: The edge's from (``edges``) or the row's id (``self``).
    source: str = Field(min_length=1, max_length=256)
    #: The edge's to (``edges``) or the id the row points to (``self``).
    target: str = Field(min_length=1, max_length=256)
    relation: str | None = Field(default=None, min_length=1, max_length=256)
    weight: str | None = Field(default=None, min_length=1, max_length=256)
    #: Names the node the row's ``source`` names.
    label: str | None = Field(default=None, min_length=1, max_length=256)
    #: Colours the node the row's ``source`` names.
    group: str | None = Field(default=None, min_length=1, max_length=256)

    def structure_key(self) -> str:
        """What the expensive part of a graph depends on: the links, never what names or colours a node."""
        return self.model_dump_json(exclude_none=True, exclude={"version", "label", "group"})


class GraphDiagnostics(BaseModel):
    """What the rows read say about the graph, before anything was cut."""

    extent: ReadExtent
    #: Distinct nodes and distinct edges in the rows read.
    nodes: int
    edges: int
    #: Rows whose ``source`` or ``target`` is empty, or whose weight is no finite number, left out.
    null_rows: int
    dropped_weights: int = 0
    #: Rows pointing at themselves.
    self_loops: int
    #: Distinct ``target`` values that are no ``source`` value: an edge table's sinks, or a self-referencing table's
    #: dangling references.
    unmatched_targets: int
    #: The from and to columns hold different kinds of values (an integer 1 and the text "1" are different nodes).
    mixed_types: bool = False
    #: Ids or references longer than :data:`KEY_CHARS`, cut there (two that differ only past it meet).
    clipped_keys: int = 0
    #: Nodes and edges read and not drawn, the heaviest kept.
    cut_nodes: int
    cut_edges: int


#: A graph's nodes: its typed key, the name it is shown by, its group, its degree (or summed weight) among the edges
#: drawn, one from it to itself counted once, how many rows name it at either end (the rows its key lists,
#: :func:`graph_members`; every node drawn is named by at least one), the first of those rows, and a row naming it at its
#: ``from`` (or ``id``) end, which its label and group describe (none for a node only ever pointed at, which keeps its own
#: value as its name).
NODES: Final = pa.schema(
    [
        pa.field("id", pa.string()),
        pa.field("name", pa.string()),
        pa.field("type", pa.string()),
        pa.field("mentions", pa.int64()),
        pa.field("rows", pa.int64()),
        pa.field("first", pa.int64()),
        pa.field("labelled_by", pa.int64()),
    ]
)
#: A graph's edges, each with what it was ranked by: its summed weight, or how many rows join the two.
EDGES: Final = pa.schema(
    [pa.field("source", pa.string()), pa.field("target", pa.string()), pa.field("description", pa.string()), pa.field("weight", pa.float64())]
)


#: A graph node's typed key.
type NodeKey = Annotated[str, Field(min_length=3, max_length=KEY_CHARS + 2)]


class DerivedGraph(BaseModel):
    """Nodes and edges in the shape the Graph panel lays out (:data:`NODES`, :data:`EDGES`), with what the read saw."""

    model_config = {"arbitrary_types_allowed": True}

    built: bool = True
    nodes: pa.Table
    edges: pa.Table
    diagnostics: GraphDiagnostics


class _GraphRows(BaseModel):
    """A graph's rows as its structure and its members are both read: the typed keys and which rows count."""

    model_config = {"arbitrary_types_allowed": True}

    #: The read's row ids and its relation and weight; its keys are ``src`` and ``dst``.
    table: pa.Table
    extent: ReadExtent
    src: pa.Array
    dst: pa.Array
    #: The rows that are edges (``edges``) or nodes (``self``): what the counts and the members are over.
    counted: pa.Array
    complete: pa.Array
    null_rows: int
    dropped_weights: int
    clipped: int


class _GraphPicks(BaseModel):
    source: ColumnView
    target: ColumnView
    relation: ColumnView | None = None
    weight: ColumnView | None = None


def _graph_columns(columns: list[ColumnView], spec: GraphSpec) -> _GraphPicks:
    edges = spec.shape is GraphShape.EDGES
    picks = _GraphPicks(
        source=picked(columns, spec.source, _KEYS, "from" if edges else "id"),
        target=picked(columns, spec.target, _KEYS, "to" if edges else "points-to"),
        relation=picked(columns, spec.relation, _GROUPS, "relation") if spec.relation else None,
        weight=picked(columns, spec.weight, _NUMERIC, "weight") if spec.weight else None,
    )
    _apart(**{("from" if edges else "id"): picks.source, ("to" if edges else "points-to"): picks.target})
    return picks


def _graph_rows(ds: lance.LanceDataset, picks: _GraphPicks, spec: GraphSpec, cap: int, within: Budget) -> _GraphRows:
    """The one read a graph's structure and a node's rows are both made from, and which of its rows count."""
    source, target, relation, weight = picks.source, picks.target, picks.relation, picks.weight
    projection = {"s": _read_as(source, KEY_CHARS), "t": _read_as(target, KEY_CHARS)}
    if relation is not None:
        projection["r"] = _read_as(relation, LABEL_CHARS)
    if weight is not None:
        projection["w"] = _read_as(weight)
    table, extent = read_spread(ds, projection, cap, within=within)
    ends = "from, to and relation" if spec.shape is GraphShape.EDGES else "id, points-to and relation"
    if relation is None:
        ends = ends.replace(" and relation", "").replace(", ", " and ")
    table, extent = _within_keys(
        table, extent, ("s", "t", *(["r"] if relation is not None else [])), f"a graph holds at most {size_in_words(KEY_BYTES)} of ids ({ends} together)"
    )
    src, clipped_src = _keys(_column(table, "s"), source.kind)
    dst, clipped_dst = _keys(_column(table, "t"), target.kind)
    # The keys are read through ``src`` and ``dst`` alone from here: the read's own copy of them is let go.
    table = table.drop_columns(["s", "t"])
    weighed = _finite(_column(table, "w")) if weight is not None else pa.array([True] * table.num_rows, pa.bool_())
    dropped = table.num_rows - _count(weighed) if weight is not None else 0
    if spec.shape is GraphShape.EDGES:
        present = _call("and", src.is_valid(), dst.is_valid())
        counted = _call("and", present, weighed)
        null_rows = table.num_rows - _count(present)
    else:
        counted = _call("and", src.is_valid(), weighed)
        null_rows = src.null_count
    complete = _call("and", _call("and", src.is_valid(), dst.is_valid()), weighed)
    return _GraphRows(
        table=table,
        extent=extent,
        src=src,
        dst=dst,
        counted=counted,
        complete=complete,
        null_rows=null_rows,
        dropped_weights=dropped,
        clipped=clipped_src + clipped_dst,
    )


def build_graph(ds: lance.LanceDataset, columns: list[ColumnView], spec: GraphSpec, *, within: Budget, cap: int | None = None) -> DerivedGraph:
    """The graph ``spec`` links, without its labels and groups (:func:`name_graph`): the rows read, grouped into distinct
    edges ranked by summed weight (or count), the :data:`GRAPH_EDGES` heaviest kept, then the :data:`GRAPH_NODES`
    best-connected nodes among them.

    Raises:
        ValidationError: A column the table lacks, one that holds values its role cannot read, or one column for both
            ends.
    """
    picks = _graph_columns(columns, spec)
    rows = _graph_rows(ds, picks, spec, cap or (STRUCTURE_ROWS if spec.shape is GraphShape.EDGES else NODE_ROWS), within)
    within.check()
    # Each step below keeps only what a later one reads: the read's keys are its largest values, and a copy of them
    # kept past its use is held to the build's peak.
    sources = rows.src.filter(rows.counted).unique()
    targets = rows.dst.filter(rows.complete).unique()
    nodes_seen = len(sources) if spec.shape is GraphShape.SELF else len(pa.concat_arrays([sources, targets]).unique())
    # A "to" is unmatched when no row names it as a "from", whatever else that row lacks.
    unmatched = len(targets) - _count(_call("is_in", targets, options=pc.SetLookupOptions(value_set=rows.src.drop_null().unique())))
    del targets
    self_loops = _count(_call("and", _call("equal", rows.src, rows.dst), rows.complete))

    edge_cols: dict[str, pa.Array] = {"s": rows.src.filter(rows.complete), "t": rows.dst.filter(rows.complete)}
    if picks.relation is not None:
        edge_cols["r"] = _text(_column(rows.table, "r")).filter(rows.complete)
    if picks.weight is not None:
        edge_cols["w"] = _number(_column(rows.table, "w")).filter(rows.complete)
    edges_table = pa.table(edge_cols)
    keys = ["s", "t", *(["r"] if picks.relation is not None else [])]
    aggregates: list[tuple[str, str]] = [("s", "count")]
    if picks.weight is not None:
        aggregates.append(("w", "sum"))
    grouped = edges_table.group_by(keys).aggregate(aggregates)
    del edges_table, edge_cols
    within.check()
    rank = grouped.column("w_sum") if picks.weight is not None else grouped.column("s_count")
    ranked = grouped.append_column("rank", pc.fill_null(pc.cast(rank, pa.float64()), 0.0)).sort_by(
        [("rank", "descending"), ("s", "ascending"), ("t", "ascending")]
    )
    del grouped, rank
    if spec.shape is GraphShape.SELF:
        # A reference to no row is counted (unmatched_targets) and not drawn: there is no node for it to point at.
        ranked = ranked.filter(_call("is_in", ranked.column("t"), options=pc.SetLookupOptions(value_set=sources)))
    # Taken, not sliced: a slice would hold every distinct edge's keys.
    kept, edges_seen = ranked.take(pa.array(range(min(GRAPH_EDGES, ranked.num_rows)), pa.int64())), ranked.num_rows
    del ranked
    heft = (pc.fill_null(kept.column("w_sum"), 0.0) if picks.weight is not None else kept.column("s_count")).cast(pa.float64())
    # An edge from a node to itself is of one node, so it weighs on it once.
    apart = _call("not_equal", kept.column("s"), kept.column("t"))
    ends = [pa.table({"n": kept.column("s"), "h": heft}), pa.table({"n": kept.column("t"), "h": heft}).filter(apart)]
    if spec.shape is GraphShape.SELF:
        # Every row is a node, an unreferenced root as much as a node pointing elsewhere.
        roots = sources.take(pa.array(range(min(GRAPH_NODES, len(sources))), pa.int64()))
        ends.append(pa.table({"n": roots, "h": pa.array([0.0] * len(roots), pa.float64())}))
    del sources
    within.check()
    degree = pa.concat_tables(ends).group_by("n", use_threads=False).aggregate([("h", "sum")])
    best = degree.sort_by([("h_sum", "descending"), ("n", "ascending")]).slice(0, GRAPH_NODES)
    keys = best.column("n").combine_chunks()
    shown = pc.SetLookupOptions(value_set=keys)
    edges = kept.append_column("h", heft).filter(_call("and", _call("is_in", kept.column("s"), options=shown), _call("is_in", kept.column("t"), options=shown)))
    nodes = _nodes_table(rows, keys, best.column("h_sum").combine_chunks())
    description = pc.fill_null(edges.column("r"), "") if picks.relation is not None else pa.array([""] * edges.num_rows, pa.string())
    if nodes_seen > nodes.num_rows:
        read_summary.cut("nodes a graph draws", f"{GRAPH_NODES:,}")
    if edges_seen > GRAPH_EDGES:
        read_summary.cut("edges a graph draws", f"{GRAPH_EDGES:,}")
    return DerivedGraph(
        nodes=nodes,
        edges=pa.table([edges.column("s"), edges.column("t"), description, edges.column("h")], schema=EDGES),
        diagnostics=GraphDiagnostics(
            extent=rows.extent,
            nodes=nodes_seen,
            edges=edges_seen,
            null_rows=rows.null_rows,
            dropped_weights=rows.dropped_weights,
            self_loops=self_loops,
            unmatched_targets=unmatched,
            mixed_types=picks.source.kind is not picks.target.kind,
            clipped_keys=rows.clipped,
            cut_nodes=max(0, nodes_seen - len(keys)),
            cut_edges=max(0, edges_seen - edges.num_rows),
        ),
    )


def _nodes_table(rows: _GraphRows, keys: pa.Array, heft: pa.Array) -> pa.Table:
    """The nodes ``keys`` names as :data:`NODES` has them, each with its ``heft`` among the edges drawn, before any label or
    group is read (:func:`name_graph`)."""
    from_end, to_end = _first_naming(rows, keys)
    return pa.table(
        [
            keys,
            _call("utf8_slice_codeunits", keys, options=pc.SliceOptions(2, 2 + LABEL_CHARS)),
            pa.array([""] * len(keys), pa.string()),
            _call("max_element_wise", _call("round", heft), pa.scalar(1.0)).cast(pa.int64()),
            _naming_counts(rows, keys),
            _call("min_element_wise", from_end, to_end),
            from_end,
        ],
        schema=NODES,
    )


#: The diagnostics of a part of a graph, whose first answer said what its read holds.
_NOTHING_SEEN: Final = GraphDiagnostics(
    extent=ReadExtent(total=0, read=0, sampled=False), nodes=0, edges=0, null_rows=0, self_loops=0, unmatched_targets=0, cut_nodes=0, cut_edges=0
)


class _Joined(BaseModel):
    """The rows of a graph's read that are edges, as the structure counts them."""

    model_config = {"arbitrary_types_allowed": True}

    rows: _GraphRows
    #: ``s``, ``t``, ``h`` (what the row adds to its edge: its weight, or one) and ``r`` (its relation, where picked).
    edges: pa.Table


def _joined(ds: lance.LanceDataset, columns: list[ColumnView], spec: GraphSpec, within: Budget) -> _Joined:
    """The edges of the read ``spec``'s graph is drawn from (:func:`_graph_rows`), a row each and none ranked or cut: what
    a graph grown past what it drew (:func:`grow_graph`) and a path through it (:func:`graph_between`) are found in."""
    picks = _graph_columns(columns, spec)
    rows = _graph_rows(ds, picks, spec, STRUCTURE_ROWS if spec.shape is GraphShape.EDGES else NODE_ROWS, within)
    within.check()
    is_edge = rows.complete
    if spec.shape is GraphShape.SELF:
        # A reference to no row is no edge: there is no node for it to point at (:func:`build_graph`).
        is_edge = _call("and", is_edge, _call("is_in", rows.dst, options=pc.SetLookupOptions(value_set=rows.src.drop_null().unique())))
    heft = _number(_column(rows.table, "w")) if picks.weight is not None else pa.array(np.ones(rows.table.num_rows))
    held = {"s": rows.src, "t": rows.dst, "h": heft}
    if picks.relation is not None:
        held["r"] = _text(_column(rows.table, "r"))
    return _Joined(rows=rows, edges=pa.table(held).filter(is_edge))


def _between(joined: _Joined, kept: pa.Array, touching: pa.Array | None = None) -> pa.Table:
    """The edges among the nodes ``kept`` names (with an end in ``touching``, where given) as :data:`EDGES` has them, the
    heaviest :data:`GRAPH_EDGES`."""
    edges = joined.edges

    def among(ids: pa.Array, how: str) -> pa.ChunkedArray:
        found = pc.SetLookupOptions(value_set=ids)
        return _call(how, _call("is_in", edges.column("s"), options=found), _call("is_in", edges.column("t"), options=found))

    chosen = edges.filter(among(kept, "and") if touching is None else _call("and", among(kept, "and"), among(touching, "or")))
    keys = ["s", "t", *(["r"] if "r" in edges.column_names else [])]
    grouped = chosen.group_by(keys, use_threads=False).aggregate([("h", "sum")])
    ranked = grouped.sort_by([("h_sum", "descending"), ("s", "ascending"), ("t", "ascending")]).slice(0, GRAPH_EDGES)
    relation = pc.fill_null(ranked.column("r"), "") if "r" in ranked.column_names else pa.array([""] * ranked.num_rows, pa.string())
    return pa.table([ranked.column("s"), ranked.column("t"), relation, ranked.column("h_sum")], schema=EDGES)


class GrownGraph(BaseModel):
    """Part of a graph past what it drew first: nodes and edges as :class:`DerivedGraph`'s, and what the read saw."""

    model_config = {"arbitrary_types_allowed": True}

    nodes: pa.Table
    edges: pa.Table
    extent: ReadExtent


def _part_of(ds: lance.LanceDataset, columns: list[ColumnView], spec: GraphSpec, joined: _Joined, keys: pa.Array, edges: pa.Table) -> GrownGraph:
    """The nodes ``keys`` names, labelled as the graph's own are, with ``edges``."""
    source, target = (_positions(edges.column(end).combine_chunks(), keys) for end in ("source", "target"))
    heft, weight = np.zeros(len(keys)), edges.column("weight").to_numpy()
    # An edge from a node to itself weighs on it once (:func:`build_graph`).
    for at, kept in ((source, source >= 0), (target, (target >= 0) & (target != source))):
        np.add.at(heft, at[kept], weight[kept])
    graph = DerivedGraph(nodes=_nodes_table(joined.rows, keys, pa.array(heft)), edges=edges, diagnostics=_NOTHING_SEEN)
    return GrownGraph(nodes=name_graph(ds, columns, spec, graph).nodes, edges=edges, extent=joined.rows.extent)


def grow_graph(ds: lance.LanceDataset, columns: list[ColumnView], spec: GraphSpec, growth: GraphGrowth, *, within: Budget) -> tuple[GrownGraph, int]:
    """The neighbours of the node ``growth`` names that are not ``shown`` yet, the heaviest joined first, at most its
    ``limit``, with every edge of theirs to it, to each other and to a node shown; and how many more it has. In the read
    the graph was drawn from, past the nodes and edges it was cut to."""
    joined = _joined(ds, columns, spec, within)
    edges, key = joined.edges, pa.scalar(growth.key)
    near = pa.concat_tables(
        [edges.filter(_call("equal", edges.column(end), key)).select([other, "h"]).rename_columns(["n", "h"]) for end, other in (("s", "t"), ("t", "s"))]
    )
    held = pa.array([growth.key, *growth.shown], pa.string())
    fresh = near.filter(_call("invert", _call("is_in", near.column("n"), options=pc.SetLookupOptions(value_set=held))))
    ranked = fresh.group_by("n", use_threads=False).aggregate([("h", "sum")]).sort_by([("h_sum", "descending"), ("n", "ascending")])
    within.check()
    added = ranked.column("n").combine_chunks().slice(0, growth.limit)
    among = _between(joined, pa.concat_arrays([added, held]), touching=added)
    if ranked.num_rows > len(added):
        read_summary.cut("neighbours one expansion adds", f"{growth.limit:,} of {ranked.num_rows:,}")
    return _part_of(ds, columns, spec, joined, added, among), ranked.num_rows - len(added)


def graph_between(ds: lance.LanceDataset, columns: list[ColumnView], spec: GraphSpec, *, within: Budget) -> tuple[_Joined, pa.Array, np.ndarray, np.ndarray]:
    """Every edge of the read ``spec``'s graph is drawn from, its ends numbered among the keys they name: what a path is
    searched in (`viewer.services.graph_paths`)."""
    joined = _joined(ds, columns, spec, within)
    ends = pa.concat_arrays([joined.edges.column("s").combine_chunks(), joined.edges.column("t").combine_chunks()]).dictionary_encode()
    numbers = ends.indices.to_numpy(zero_copy_only=False).astype(np.int64)
    return joined, ends.dictionary, numbers[: joined.edges.num_rows], numbers[joined.edges.num_rows :]


def graph_on(ds: lance.LanceDataset, columns: list[ColumnView], spec: GraphSpec, joined: _Joined, keys: pa.Array) -> GrownGraph:
    """The nodes ``keys`` names and the edges among them."""
    return _part_of(ds, columns, spec, joined, keys, _between(joined, keys))


def graph_body(graph: DerivedGraph) -> bytes:
    """``graph`` as its answer: two parts, ``nodes`` (with ``built`` and the ``diagnostics`` in their metadata) and
    ``edges``, the node's group dictionary-encoded, a closed set of a column's values (`docs/design/data-path.md` §5)."""
    return arrow_body(
        part(dictionary_encoded(graph.nodes, ["type"]), "nodes", built=graph.built, diagnostics=graph.diagnostics.model_dump(mode="json")),
        part(graph.edges, "edges"),
    )


def grown_body(grown: GrownGraph, paths: pa.Table | None = None, **metadata: object) -> bytes:
    """``grown`` as its answer, shaped as :func:`graph_body`'s, ``metadata`` and the read's ``extent`` on the nodes and
    ``paths`` a third part where there are any to give."""
    return arrow_body(
        part(dictionary_encoded(grown.nodes, ["type"]), "nodes", built=True, extent=grown.extent.model_dump(mode="json"), **metadata),
        part(grown.edges, "edges"),
        *([] if paths is None else [part(paths, "paths")]),
    )


def graph_kept(graph: DerivedGraph) -> bytes:
    """``graph`` as it is kept between its build and its naming: its diagnostics as one line of JSON, then its nodes'
    stream's length (eight bytes, little-endian), its nodes and its edges, each one Arrow IPC stream."""
    answered(graph.nodes.num_rows + graph.edges.num_rows)
    nodes, edges = encode_arrow_stream(graph.nodes), encode_arrow_stream(graph.edges)
    return graph.diagnostics.model_dump_json().encode() + b"\n" + len(nodes).to_bytes(8, "little") + nodes + edges


def graph_unkept(body: bytes) -> DerivedGraph:
    """The graph :func:`graph_kept` kept, its streams read through the one validating decoder (`workbench.arrow_ipc`)."""
    head, _, rest = body.partition(b"\n")
    size = int.from_bytes(rest[:8], "little")
    nodes, edges = rest[8 : 8 + size], rest[8 + size :]
    return DerivedGraph(
        nodes=decode_arrow_body(nodes, max_bytes=len(body), framing="stream"),
        edges=decode_arrow_body(edges, max_bytes=len(body), framing="stream"),
        diagnostics=GraphDiagnostics.model_validate_json(head),
    )


def _naming(rows: _GraphRows, keys: list[str]) -> pa.Array:
    """Which rows name any of ``keys``: the counted rows whose ``source`` or ``target`` is one. The one definition both a
    node's count and its rows read."""
    any_of = pc.SetLookupOptions(value_set=pa.array(keys, pa.string()))
    mine = _call("or_kleene", _call("is_in", rows.src, options=any_of), _call("is_in", rows.dst, options=any_of))
    return _call("and", _call("coalesce", mine, pa.scalar(value=False)), rows.counted)


def _positions(end: pa.Array, keys: pa.Array) -> np.ndarray:
    """Which of ``keys`` each value of ``end`` is, -1 for none: looked up in a set of ``keys`` alone, so a lookup holds the
    nodes drawn, never a set of every key the read named."""
    return _call("index_in", end, options=pc.SetLookupOptions(value_set=keys)).fill_null(-1).to_numpy(zero_copy_only=False).astype(np.int64, copy=False)


def _first_naming(rows: _GraphRows, keys: pa.Array) -> tuple[pa.Array, pa.Array]:
    """For each of ``keys``, the first counted row naming it at its ``from`` end and at its ``to`` end (a null where no
    row does): :func:`_naming`'s rows, by end."""
    rowids = _column(rows.table, ROW_ID).cast(pa.int64()).to_numpy(zero_copy_only=False)
    counted = rows.counted.to_numpy(zero_copy_only=False)
    ends: list[pa.Array] = []
    for end in (rows.src, rows.dst):
        at = _positions(end, keys)
        named = np.flatnonzero((at >= 0) & counted)
        found, first = np.unique(at[named], return_index=True)
        rowid = np.zeros(len(keys), dtype=np.int64)
        rowid[found] = rowids[named[first]]
        missing = np.ones(len(keys), dtype=bool)
        missing[found] = False
        ends.append(pa.array(rowid, pa.int64(), mask=missing))
    return ends[0], ends[1]


def _naming_counts(rows: _GraphRows, keys: pa.Array) -> pa.Array:
    """How many counted rows name each of ``keys`` (:func:`_naming`'s rows, for every node at once): a row counts once
    for each distinct key it names."""
    counted = rows.counted.to_numpy(zero_copy_only=False)
    other = _call("coalesce", _call("not_equal", rows.src, rows.dst), pa.scalar(value=True)).to_numpy(zero_copy_only=False)
    counts = np.zeros(len(keys), dtype=np.int64)
    for end, kept in ((rows.src, counted), (rows.dst, counted & other)):
        at = _positions(end, keys)
        counts += np.bincount(at[(at >= 0) & kept], minlength=len(keys))
    return pa.array(counts, pa.int64())


def name_graph(ds: lance.LanceDataset, columns: list[ColumnView], spec: GraphSpec, graph: DerivedGraph) -> DerivedGraph:
    """``graph`` with each node's label and group read from one row naming it as its source: the label and group columns
    are read for the nodes drawn alone, after the cut.

    Raises:
        ValidationError: A label or group column the table lacks or cannot read for its role.
    """
    label = picked(columns, spec.label, _LABELS, "label") if spec.label else None
    group = picked(columns, spec.group, _GROUPS, "colour") if spec.group else None
    labelled_by = graph.nodes.column("labelled_by").combine_chunks()
    rowids = _call("unique", labelled_by.drop_null())
    if (label is None and group is None) or len(rowids) == 0:
        return graph
    projection = {name: _read_as(column, LABEL_CHARS) for name, column in (("l", label), ("g", group)) if column is not None}
    found = read_rows(ds, projection, lambda read: _texts_cut(read, projection), rowids)
    at = _call("index_in", labelled_by, options=pc.SetLookupOptions(value_set=_column(found, ROW_ID).cast(pa.int64())))
    nodes = graph.nodes
    for name, read in (("name", "l"), ("type", "g")):
        if read in found.column_names:
            value = _text(_column(found, read)).take(at)
            index = nodes.schema.get_field_index(name)
            nodes = nodes.set_column(index, NODES.field(name), _call("coalesce", value, nodes.column(name).combine_chunks()))
    return graph.model_copy(update={"nodes": nodes})


def graph_members(ds: lance.LanceDataset, columns: list[ColumnView], spec: GraphSpec, keys: list[str], *, within: Budget) -> tuple[pa.Array, ReadExtent]:
    """The row ids of the rows that name any of the nodes ``keys``, in the read their graph was drawn from
    (:func:`_naming`)."""
    picks = _graph_columns(columns, spec)
    rows = _graph_rows(ds, picks, spec, STRUCTURE_ROWS if spec.shape is GraphShape.EDGES else NODE_ROWS, within)
    within.check()
    return _column(rows.table, ROW_ID).filter(_naming(rows, keys)), rows.extent


# ── Tree ─────────────────────────────────────────────────────────────────────────────────────────────────────────────


class TreeShape(StrEnum):
    #: Each row is a node: an id and its parent's id.
    PARENT = "parent"
    #: Each row's place is one path, its levels joined by a separator.
    PATH = "path"


class TreeSpec(Picks):
    """What a person picked for a tree."""

    shape: TreeShape
    #: The row's id (``parent``) or its path (``path``).
    node: str = Field(min_length=1, max_length=256)
    #: The parent's id (``parent`` only).
    parent: str | None = Field(default=None, min_length=1, max_length=256)
    #: The separator between a path's levels (``path`` only).
    separator: str = Field(default="/", min_length=1, max_length=8)
    #: Names a node (``parent`` only; a path's levels name themselves).
    label: str | None = Field(default=None, min_length=1, max_length=256)
    #: A number each row adds to its node's area; unset, each row counts one.
    size: str | None = Field(default=None, min_length=1, max_length=256)

    def structure_key(self) -> str:
        return self.model_dump_json(exclude_none=True, exclude={"version", "label"})


class TreeNode(BaseModel):
    """One node of the tree, in the shape the treemap draws: a branch's area is its leaves' ``value``s.

    ``id`` is the node's key, which a node's rows are asked for by (:func:`tree_members`); ``rows`` is how many rows
    that key lists: the rows at or below the node (a "(itself)" leaf: the rows at the node alone). A node standing for
    branches the read left out has no key."""

    name: str
    id: str | None = None
    value: float | None = None
    rows: int
    #: A row of the node, which its label is read from.
    first: int | None = None
    children: list[TreeNode] | None = None


class TreeDiagnostics(BaseModel):
    extent: ReadExtent
    #: Distinct nodes in the rows read.
    nodes: int
    roots: int
    #: Nodes whose parent names no node read: shown at the top.
    orphans: int
    #: Nodes on a cycle, or below one, which no root reaches: left out.
    cycles: int
    #: Rows with no id or no path, or whose size is no finite number, left out.
    null_rows: int
    dropped_sizes: int = 0
    #: Ids, references or paths longer than the read takes, cut there.
    clipped: int = 0
    depth: int
    #: Nodes read and not drawn: past the deepest level, or among a node's smallest children (each node shows its
    #: largest :data:`TREE_CHILDREN`, the rest as one "more" leaf).
    cut_nodes: int


class DerivedTree(BaseModel):
    built: bool = True
    hierarchy: TreeNode
    diagnostics: TreeDiagnostics
    #: The treemap's unclustered-bucket name; a derived tree has none.
    noise_label: str = ""


class TreeKey(BaseModel):
    """A tree node's key: a path's levels or an id's typed key, and whether it is the node alone ("(itself)")."""

    path: list[str] | None = Field(default=None, max_length=TREE_DEPTH)
    id: str | None = Field(default=None, max_length=KEY_CHARS + 2)
    alone: bool = False

    def encoded(self) -> str:
        return json.dumps(self.model_dump(exclude_none=True, exclude_defaults=True), ensure_ascii=False, separators=(",", ":"))


#: What a path tree's build holds at its peak beside its structure: its read, :data:`READ_BYTES` of values, while its
#: paths are split. Measured 2026-12-07 (pylance 15.0.0, the media image's allocator settings): +145 MiB at most.
PATH_READ_PEAK: Final = 145 * 1024 * 1024
#: What one level of a path costs at the structure's peak: measured 2026-12-07 as the slope of the peak between 1,000,000
#: and 2,500,000 levels, 87 bytes on 1,000,000 distinct 16-level paths of one-character levels (every level a node of
#: its own) and 56 on 96 MB of 16-level paths whose levels are all distinct 12-character names.
LEVEL_PEAK_BYTES: Final = 87
#: The most levels of paths a path tree's structure takes, the read thinned evenly to fit; a node is a distinct path up
#: to a level, so the structure holds at most this many nodes: what of the build's reservation its read leaves, at the
#: dearest level measured (2,494,887). At it, thinned, the dearest build measured peaked +231 MiB (1,000,000 distinct
#: 16-level paths, 1.2 s; 2026-12-07): a split past it stops there and lets go of what it held before the next.
PATH_LEVELS: Final = (DERIVED_BUILD_BYTES - PATH_READ_PEAK) // LEVEL_PEAK_BYTES
#: The most bytes of distinct level names a path tree's structure holds, the read thinned evenly to fit: they are held
#: twice over while they are numbered, so a read of 96 MB of distinct 120-character names peaked +349 MiB without it, at
#: the reservation's edge, and +207 at it, thinned (measured 2026-12-07).
PATH_TEXT_BYTES: Final = 32 * 1024 * 1024
#: How many rows' paths are split at once, and how many bytes of their text: 8,192 rows of 60-level paths of 7-character
#: levels split into about 5 MB of levels before all but the first :data:`TREE_DEPTH` of each are dropped, and each
#: step of a slice (its cut, its split, its kept levels and their names) is a copy of at most its text.
SPLIT_ROWS: Final = 8_192
SPLIT_BYTES: Final = 2 * 1024 * 1024


class _PathLevels(BaseModel):
    """Every row's path as a tree reads it, as arrays: split at the separator, empty levels dropped (a leading, trailing
    or doubled separator adds none), each cut to :data:`SEGMENT_CHARS`, at most :data:`TREE_DEPTH` of them. Level ``i``
    is row ``row[i]``'s level ``depth[i]``, the text ``segments[segment[i]]``; each distinct text is held once. The one
    definition the tree's nodes and a node's rows are both read by."""

    model_config = {"arbitrary_types_allowed": True}

    row: np.ndarray
    depth: np.ndarray
    segment: np.ndarray
    segments: pa.Array
    #: How many levels each row has.
    count: np.ndarray


class _PathsPast(BaseModel):
    """A split of paths stopped at a bound: how many of its rows it had split within it, and what the bound holds."""

    within: int
    held: str


def _path_levels(text: pa.ChunkedArray, separator: str, within: Budget, step: int = 1) -> _PathLevels | _PathsPast:
    """The paths of ``text``'s every ``step``-th row, each cut to :data:`PATH_CHARS`, split into their levels
    (:class:`_PathLevels`, a row numbered among those taken), :data:`SPLIT_ROWS` rows and :data:`SPLIT_BYTES` of their
    text at a time, so neither the cut, the split nor the levels' text is ever held for the whole read: each slice's
    levels are numbered by the slice's own distinct texts, which are numbered across the slices at the end. The split
    stops at the first row past :data:`PATH_LEVELS` levels or :data:`PATH_TEXT_BYTES` of distinct texts the slices hold,
    and says how far it got (:class:`_PathsPast`), so nothing past a bound is ever held."""
    rows, depths, local, distinct = [], [], [], []
    held, named = 0, 0
    taken = np.arange(0, len(text), step)
    # Each row's bytes up to it, a row's own counted at most as its cut can hold (four bytes a character).
    widths = np.minimum(_call("binary_length", text).fill_null(0).to_numpy(), 4 * PATH_CHARS)
    reach = np.cumsum(widths[taken] if step > 1 else widths, dtype=np.int64)
    del widths
    start = 0
    while start < len(taken):
        within.check()
        before = int(reach[start - 1]) if start else 0
        end = min(max(int(np.searchsorted(reach, before + SPLIT_BYTES, side="right")), start + 1), start + SPLIT_ROWS)
        # The rows of a slice are taken from the stretch of the read they span alone, never the whole read.
        low = int(taken[start])
        picked = text.slice(low, int(taken[end - 1]) - low + 1).take(pa.array(taken[start:end] - low))
        cut = _text(picked.combine_chunks(), PATH_CHARS)
        split = _call("split_pattern", cut, options=pc.SplitPatternOptions(pattern=separator))
        owner = np.asarray(_call("list_parent_indices", split), dtype=np.int64)
        levels = split.flatten()
        filled = _call("greater", _call("utf8_length", levels), pa.scalar(0)).to_numpy(zero_copy_only=False)
        owner, levels = owner[filled], levels.filter(pa.array(filled))
        # Each level's place in its row's path: rows are in order, so it is its distance from its row's first level.
        first = np.flatnonzero(np.r_[True, owner[1:] != owner[:-1]]) if len(owner) else np.zeros(0, dtype=np.int64)
        depth = np.arange(len(owner)) - np.repeat(first, np.diff(np.r_[first, len(owner)]))
        kept = depth < TREE_DEPTH
        owner, depth = owner[kept], depth[kept]
        encoded = _call("dictionary_encode", _text(levels.filter(pa.array(kept)), SEGMENT_CHARS))
        ids = encoded.indices.to_numpy(zero_copy_only=False).astype(np.int32, copy=False)
        # Up to each row, the levels taken and the bytes of the distinct texts held, with those of the slices before:
        # a distinct text is held from the first row that names it.
        span = end - start
        _, first = np.unique(ids, return_index=True)
        widths = _call("binary_length", encoded.dictionary).to_numpy(zero_copy_only=False)
        reached = held + np.cumsum(np.bincount(owner, minlength=span))
        held_text = named + np.cumsum(np.bincount(owner[first], weights=widths, minlength=span))
        over = (reached > PATH_LEVELS) | (held_text > PATH_TEXT_BYTES)
        if over.any():
            past = int(np.argmax(over))
            return _PathsPast(
                within=start + past,
                held=(
                    f"a tree holds at most {PATH_LEVELS:,} path parts (each level of each row's path is one)"
                    if reached[past] > PATH_LEVELS
                    else f"a tree holds at most {size_in_words(PATH_TEXT_BYTES)} of different level names"
                ),
            )
        held, named = int(reached[-1]) if len(reached) else held, int(held_text[-1]) if len(held_text) else named
        rows.append((owner + start).astype(np.int32))
        depths.append(depth.astype(np.int8))
        local.append(ids)
        distinct.append(encoded.dictionary)
        start = end
    within.check()
    offsets = np.cumsum([0, *(len(d) for d in distinct)])
    # The slices' texts are numbered across the slices by sorting them, not by hashing: Arrow's dictionary encoding of
    # 2,500,000 distinct 12-character texts peaked 209 MiB over its input, their sort 97 (measured 2026-12-07).
    joined = pa.concat_arrays(distinct) if distinct else pa.array([], pa.string())
    distinct.clear()
    order = _call("array_sort_indices", joined).to_numpy(zero_copy_only=False)
    ordered = joined.take(pa.array(order))
    del joined
    change = np.ones(len(ordered), dtype=bool)
    if len(ordered) > 1:
        change[1:] = _call("not_equal", ordered.slice(1), ordered.slice(0, len(ordered) - 1)).to_numpy(zero_copy_only=False)
    segments = ordered.filter(pa.array(change))
    del ordered
    numbered = np.empty(len(order), dtype=np.int32)
    numbered[order] = np.cumsum(change, dtype=np.int32) - 1
    del order, change
    segment = np.concatenate([numbered[offsets[i] + ids] for i, ids in enumerate(local)]) if local else np.zeros(0, dtype=np.int32)
    row = np.concatenate(rows) if rows else np.zeros(0, dtype=np.int32)
    return _PathLevels(
        row=row,
        depth=np.concatenate(depths) if depths else np.zeros(0, dtype=np.int8),
        segment=segment,
        segments=segments,
        count=np.bincount(row, minlength=len(taken)),
    )


def _path_step(text: pa.ChunkedArray, separator: str, within: Budget) -> tuple[int, str, _PathLevels | None]:
    """Every how many rows of ``text`` the paths fit the bounds of :func:`_path_levels`, what the bound that thinned them
    holds, and the split when every row fits. A split past a bound stops there, and is made again over every
    ``step``-th row, ``step`` grown by how far the last one got, so the rows taken are spread over the whole read."""
    step, held = 1, ""
    while True:
        split = _path_levels(text, separator, within, step)
        if isinstance(split, _PathLevels):
            return step, held, split if step == 1 else None
        # A split stopped after ``within`` of its rows; as many fit again if each is ``step * taken / within`` apart.
        taken = -(-len(text) // step)
        step, held = max(step + 1, -(-step * taken // max(split.within, 1))), split.held


class _Nodes[N](Protocol):
    """A tree's nodes as :class:`_Shaper` draws them, whatever a node is in the store's own terms."""

    @property
    def roots(self) -> list[N]: ...
    def kids(self, node: N) -> list[N]: ...
    def total(self, node: N) -> float: ...
    def rows(self, node: N) -> int: ...
    def own(self, node: N) -> float: ...
    def own_rows(self, node: N) -> int: ...
    def size(self, node: N) -> int: ...
    def order(self, nodes: list[N]) -> list[N]: ...
    def name(self, node: N) -> str: ...
    def key(self, node: N) -> TreeKey: ...


class _IdNodes:
    """A parent tree's nodes, keyed by their typed ids, with every node's area and rows (:meth:`weigh`)."""

    def __init__(self, shaped: _Structure) -> None:
        self.children = shaped.children
        self.own_of = shaped.own
        self.own_rows_of = shaped.own_rows
        self.top = shaped.roots
        self.total_of: dict[str, float] = {}
        self.rows_of: dict[str, int] = {}
        self.weigh()

    def weigh(self) -> None:
        """Every node's area and rows: its own and its subtree's, iteratively so a deep tree does not exhaust the stack."""
        stack: list[tuple[str, bool]] = [(r, False) for r in self.top]
        while stack:
            node, done = stack.pop()
            if done:
                kids = self.children.get(node, [])
                self.total_of[node] = self.own_of.get(node, 0.0) + sum(self.total_of.get(c, 0.0) for c in kids)
                self.rows_of[node] = self.own_rows_of.get(node, 0) + sum(self.rows_of.get(c, 0) for c in kids)
                continue
            stack.append((node, True))
            stack.extend((c, False) for c in self.children.get(node, []) if c not in self.total_of)

    @property
    def roots(self) -> list[str]:
        return self.top

    def kids(self, node: str) -> list[str]:
        return self.children.get(node, [])

    def total(self, node: str) -> float:
        return self.total_of.get(node, 0.0)

    def rows(self, node: str) -> int:
        return self.rows_of.get(node, 0)

    def own(self, node: str) -> float:
        return self.own_of.get(node, 0.0)

    def own_rows(self, node: str) -> int:
        return self.own_rows_of.get(node, 0)

    def size(self, node: str) -> int:
        count, stack = 0, [node]
        while stack:
            count += 1
            stack.extend(self.children.get(stack.pop(), []))
        return count

    def order(self, nodes: list[str]) -> list[str]:
        """``nodes`` largest first, a tie by key."""
        return sorted(nodes, key=lambda c: (-self.total(c), c))

    def name(self, node: str) -> str:
        return _shown(node)

    def key(self, node: str) -> TreeKey:
        return TreeKey(id=node)


class _PathNodes:
    """A path tree's nodes as integer arrays, one per distinct prefix: node ``n``'s parent is ``parent[n]`` (-1 at the
    top) and its last level the text ``segments[segment[n]]``, numbered level by level in the order the rows first
    reach them, so a node is two integers and its prefix's text is made only for the nodes drawn (:meth:`key`). Areas
    and rows are summed with the parent tree's arithmetic (:class:`_IdNodes`): a node's own amounts row by row, then its
    children's totals added to it in that order as Python's ``sum`` adds them, so both trees draw the same numbers.
    Its size is bounded where its levels are split (:data:`PATH_LEVELS`, :data:`PATH_TEXT_BYTES`).
    """

    def __init__(self, levels: _PathLevels, counted: np.ndarray, amounts: np.ndarray, within: Budget) -> None:
        self.segments = levels.segments
        row, depth, segment = levels.row, levels.depth, levels.segment
        if not counted.all():
            take = counted[row]
            row, depth, segment = row[take], depth[take], segment[take]
        breadth = max(1, len(self.segments))
        here = np.full(len(counted), -1, dtype=np.int32)
        parents, segs, self.bounds = [], [], [0]
        for level in range(TREE_DEPTH):
            within.check()
            at = np.flatnonzero(depth == level)
            if not len(at):
                break
            reached = row[at]
            above = here[reached]
            _, first, inverse = np.unique((above.astype(np.int64) + 1) * breadth + segment[at], return_index=True, return_inverse=True)
            made = np.argsort(first, kind="stable")
            rank = np.empty_like(made)
            rank[made] = np.arange(len(made))
            here[reached] = self.bounds[-1] + rank[inverse]
            parents.append(above[first[made]])
            segs.append(segment[at][first[made]])
            self.bounds.append(self.bounds[-1] + len(made))
        self.parent = np.concatenate(parents) if parents else np.zeros(0, dtype=np.int32)
        self.segment = np.concatenate(segs) if segs else np.zeros(0, dtype=np.int32)
        #: Each row's node (its whole path's), -1 for a row left out.
        self.row_node = here
        nodes = len(self.parent)
        leaves = here[here >= 0]
        self.own_of = np.bincount(leaves, weights=amounts[here >= 0], minlength=nodes)
        self.own_rows_of = np.bincount(leaves, minlength=nodes).astype(np.int32)
        self.total_of = self.own_of.copy()
        self.rows_of = self.own_rows_of.copy()
        self.size_of = np.ones(nodes, dtype=np.int32)
        # Children grouped under their parents, each group in the order its nodes were made (:meth:`kids`).
        self.by_parent = np.argsort(self.parent, kind="stable").astype(np.int32)
        self.groups = np.searchsorted(self.parent[self.by_parent], np.arange(-1, nodes + 1)).astype(np.int32)
        for lo, hi in reversed(list(zip(self.bounds[1:-1], self.bounds[2:], strict=True))):
            within.check()
            self._lift(lo, hi)

    def _lift(self, lo: int, hi: int) -> None:
        """Add the totals of the nodes ``lo``..``hi`` (one level, complete) to their parents'."""
        order = np.argsort(self.parent[lo:hi], kind="stable")
        kids = (np.arange(lo, hi, dtype=np.int32))[order]
        above = self.parent[kids]
        np.add.at(self.rows_of, above, self.rows_of[kids])
        np.add.at(self.size_of, above, self.size_of[kids])
        starts = np.flatnonzero(np.r_[True, above[1:] != above[:-1]])
        counts = np.diff(np.r_[starts, len(above)])
        values = self.total_of[kids]
        sums = values[starts].copy()
        # Python's ``sum`` compensates its rounding; of one or two values it is their plain sum, so only a group of three
        # or more is summed by it.
        two = counts == 2
        sums[two] += values[starts[two] + 1]
        for group in np.flatnonzero(counts > 2):
            sums[group] = sum(values[starts[group] : starts[group] + counts[group]].tolist())
        heads = above[starts]
        self.total_of[heads] = self.own_of[heads] + sums

    @property
    def roots(self) -> list[int]:
        return self.kids(-1)

    def kids(self, node: int) -> list[int]:
        return self.by_parent[self.groups[node + 1] : self.groups[node + 2]].tolist()

    def total(self, node: int) -> float:
        return float(self.total_of[node])

    def rows(self, node: int) -> int:
        return int(self.rows_of[node])

    def own(self, node: int) -> float:
        return float(self.own_of[node])

    def own_rows(self, node: int) -> int:
        return int(self.own_rows_of[node])

    def size(self, node: int) -> int:
        return int(self.size_of[node])

    def order(self, nodes: list[int]) -> list[int]:
        """``nodes`` largest first, a tie by its last level (siblings share the rest of their path)."""
        names = self.segments.take(pa.array(self.segment[nodes] if nodes else [], pa.int64())).to_pylist()
        return [n for _, _, n in sorted(zip((-self.total(n) for n in nodes), names, nodes, strict=True))]

    def name(self, node: int) -> str:
        return str(self.segments[int(self.segment[node])].as_py())

    def key(self, node: int) -> TreeKey:
        path: list[str] = []
        while node >= 0:
            path.append(self.name(node))
            node = int(self.parent[node])
        return TreeKey(path=path[::-1])

    def find(self, path: list[str]) -> int:
        """The node ``path`` names, or -1."""
        node = -1
        for level, text in enumerate(path):
            if level + 1 >= len(self.bounds):
                return -1
            index = _call("index", self.segments, options=pc.IndexOptions(pa.scalar(text, pa.string()))).as_py()
            lo, hi = self.bounds[level], self.bounds[level + 1]
            match = np.flatnonzero((self.parent[lo:hi] == node) & (self.segment[lo:hi] == index))
            if index < 0 or not len(match):
                return -1
            node = lo + int(match[0])
        return node

    def members(self, node: int, *, alone: bool) -> np.ndarray:
        """Whether each node is ``node`` or (unless ``alone``) below it."""
        inside = np.zeros(len(self.parent), dtype=bool)
        inside[node] = True
        if not alone:
            for lo, hi in zip(self.bounds[1:-1], self.bounds[2:], strict=True):
                if hi > node:
                    inside[lo:hi] |= inside[np.maximum(self.parent[lo:hi], 0)] & (self.parent[lo:hi] >= 0)
        return inside


class _Shaper[N]:
    """Turns ``nodes`` under the roots into :class:`TreeNode`s within the tree's bounds, counting what it leaves out."""

    def __init__(self, nodes: _Nodes[N]) -> None:
        self.nodes = nodes
        self.shown = 0
        self.cut = 0
        self.depth = 0

    def shape(self, node: N, depth: int) -> TreeNode:
        nodes = self.nodes
        self.shown += 1
        self.depth = max(self.depth, depth)
        kids = nodes.order(nodes.kids(node))
        name = nodes.name(node)
        key = nodes.key(node).encoded()
        if not kids:
            return TreeNode(name=name, id=key, value=nodes.own(node), rows=nodes.rows(node))
        if depth >= TREE_DEPTH or self.shown >= TREE_NODES:
            self.cut += nodes.size(node) - 1
            return TreeNode(name=name, id=key, value=nodes.total(node), rows=nodes.rows(node))
        out = [self.shape(c, depth + 1) for c in kids[:TREE_CHILDREN] if self.shown < TREE_NODES]
        rest = kids[len(out) :]
        if rest:
            self.cut += sum(nodes.size(c) for c in rest)
            out.append(TreeNode(name=f"{len(rest):,} more", value=sum(nodes.total(c) for c in rest), rows=sum(nodes.rows(c) for c in rest)))
        if nodes.own_rows(node) > 0:
            alone = nodes.key(node).model_copy(update={"alone": True}).encoded()
            out.append(TreeNode(name=f"{name} (itself)", id=alone, value=nodes.own(node), rows=nodes.own_rows(node)))
        return TreeNode(name=name, id=key, rows=nodes.rows(node), children=out)


def _top[N](shaper: _Shaper[N]) -> TreeNode:
    """The tree's one root over its roots: the largest :data:`TREE_CHILDREN` of them, the rest as one "more" leaf."""
    nodes = shaper.nodes
    roots = nodes.roots
    ordered = nodes.order(roots)
    children: list[TreeNode] = []
    for root in ordered[:TREE_CHILDREN]:
        if shaper.shown >= TREE_NODES:
            break
        children.append(shaper.shape(root, 1))
    rest = ordered[len(children) :]
    if rest:
        shaper.cut += sum(nodes.size(r) for r in rest)
        children.append(TreeNode(name=f"{len(rest):,} more", value=sum(nodes.total(r) for r in rest), rows=sum(nodes.rows(r) for r in rest)))
    return TreeNode(name="All rows", rows=sum(nodes.rows(r) for r in roots), children=children)


class _TreeRows(BaseModel):
    """A tree's rows as its structure and its members are both read: each row's node, its amount, and whether it counts."""

    model_config = {"arbitrary_types_allowed": True}

    extent: ReadExtent
    rowids: list[int]
    #: Each row's typed id in a parent tree (``None``: the row is left out); empty in a path tree.
    nodes: list[str | None]
    parents: list[str | None]
    #: Each row's levels in a path tree.
    levels: _PathLevels | None = None
    #: Whether each row counts: it has a node and a finite size.
    counted: list[bool]
    amounts: list[float]
    null_rows: int
    dropped_sizes: int
    clipped: int


class _TreePicks(BaseModel):
    node: ColumnView
    parent: ColumnView | None = None
    size: ColumnView | None = None


def _tree_columns(columns: list[ColumnView], spec: TreeSpec) -> _TreePicks:
    size = picked(columns, spec.size, _NUMERIC, "size") if spec.size else None
    if spec.shape is TreeShape.PATH:
        return _TreePicks(node=picked(columns, spec.node, frozenset({ColumnKind.TEXT}), "path"), size=size)
    if spec.parent is None:
        raise ValidationError("a parent tree needs the column that names each row's parent")
    node = picked(columns, spec.node, _KEYS, "id")
    parent = picked(columns, spec.parent, _KEYS, "parent")
    _apart(id=node, parent=parent)
    return _TreePicks(node=node, parent=parent, size=size)


def _tree_rows(ds: lance.LanceDataset, picks: _TreePicks, spec: TreeSpec, within: Budget, cap: int | None = None) -> _TreeRows:
    """The one read a tree's structure and a node's rows are both made from, and each row's node."""
    node, parent, size = picks.node, picks.parent, picks.size
    path_shape = spec.shape is TreeShape.PATH
    projection = {"n": _read_as(node, PATH_CHARS if path_shape else KEY_CHARS)}
    if parent is not None:
        projection["p"] = _read_as(parent, KEY_CHARS)
    if size is not None:
        projection["z"] = _read_as(size)
    table, extent = read_spread(ds, projection, cap or (STRUCTURE_ROWS if path_shape else NODE_ROWS), within=within)
    within.check()
    levels: _PathLevels | None = None
    if path_shape or parent is None:
        # The read's chunks are split as they are, never joined into one copy of the whole read.
        step, held, levels = _path_step(table.column("n").cast(pa.string()), spec.separator, within)
        if levels is None:
            # Thinned, the read is let go before the rows kept are split again, so the two are never held with a split.
            table, extent = _thinned(table, extent, step, held)
            split = _path_levels(table.column("n").cast(pa.string()), spec.separator, within)
            if not isinstance(split, _PathLevels):
                raise TypeError("the rows a split fitted split past its bounds")
            levels = split
    else:
        table, extent = _within_keys(table, extent, ("n", "p"), f"a tree holds at most {size_in_words(KEY_BYTES)} of ids and parents")
    sized = _finite(_column(table, "z")) if size is not None else pa.array([True] * table.num_rows, pa.bool_())
    dropped = table.num_rows - _count(sized) if size is not None else 0
    amounts = _number(_column(table, "z")).to_pylist() if size is not None else [1.0] * table.num_rows
    nodes: list[str | None] = []
    parents: list[str | None] = [None] * table.num_rows
    if levels is not None:
        clipped = _count(_call("greater", _call("utf8_length", table.column("n").cast(pa.string())), pa.scalar(PATH_CHARS)))
        has_node = (levels.count > 0).tolist()
    elif parent is None:
        raise TypeError("a parent tree's rows name their parent")
    else:
        ids, clipped_ids = _keys(_column(table, "n"), node.kind)
        refs, clipped_refs = _keys(_column(table, "p"), parent.kind)
        clipped = clipped_ids + clipped_refs
        nodes = list(ids.to_pylist())
        parents = list(refs.to_pylist())
        has_node = [n is not None for n in nodes]
    sized_list = sized.to_pylist()
    null_rows = sum(1 for n in has_node if not n)
    for i, ok in enumerate(sized_list):
        if not ok and nodes:
            nodes[i] = None
    return _TreeRows(
        extent=extent,
        rowids=[int(r) for r in _column(table, ROW_ID).to_pylist()],
        nodes=nodes,
        parents=parents,
        levels=levels,
        counted=[bool(h and ok) for h, ok in zip(has_node, sized_list, strict=True)],
        amounts=[float(a) if ok else 0.0 for a, ok in zip(amounts, sized_list, strict=True)],
        null_rows=null_rows,
        dropped_sizes=dropped,
        clipped=clipped,
    )


class _Structure(BaseModel):
    """A parent tree's nodes keyed by their typed ids."""

    children: dict[str, list[str]]
    roots: list[str]
    own: dict[str, float]
    own_rows: dict[str, int]
    #: How many nodes the structure holds.
    nodes: int
    first: dict[str, int]
    orphans: int = 0
    cycles: int = 0
    #: Each row's node in the structure's terms, or ``None`` for a row left out.
    row_node: list[str | None]


def _path_nodes(rows: _TreeRows, within: Budget) -> _PathNodes:
    """A path tree's nodes (:class:`_PathNodes`) over the rows that count."""
    if rows.levels is None:
        raise TypeError("a path tree's rows carry their levels")
    return _PathNodes(rows.levels, np.asarray(rows.counted, dtype=bool), np.asarray(rows.amounts, dtype=np.float64), within)


def _structure(rows: _TreeRows, within: Budget) -> _Structure:
    """A parent tree's nodes over the rows that count, with its orphans and the nodes on a cycle (left out)."""
    own: dict[str, float] = defaultdict(float)
    own_rows: dict[str, int] = defaultdict(int)
    first: dict[str, int] = {}
    children: dict[str, list[str]] = defaultdict(list)
    roots: list[str] = []
    row_node: list[str | None] = []
    parent_of: dict[str, str | None] = {}
    for i, node in enumerate(rows.nodes):
        if i % CHECK_EVERY == 0:
            within.check()
        if not isinstance(node, str):
            row_node.append(None)
            continue
        own[node] += rows.amounts[i]
        own_rows[node] += 1
        reference = rows.parents[i]
        parent_of.setdefault(node, reference if reference != node else None)
        first.setdefault(node, rows.rowids[i])
        row_node.append(node)
    orphans = 0
    for node, reference in parent_of.items():
        if reference is None:
            roots.append(node)
        elif reference in parent_of:
            children[reference].append(node)
        else:
            orphans += 1
            roots.append(node)
    reached: set[str] = set()
    stack = list(roots)
    while stack:
        n = stack.pop()
        if n in reached:
            continue
        reached.add(n)
        stack.extend(children.get(n, []))
    cycles = len(parent_of) - len(reached)
    # A node on a cycle is drawn nowhere, so its rows are no node's rows either.
    row_node = [n if n is None or n in reached else None for n in row_node]
    return _Structure(
        children=children,
        roots=roots,
        own=own,
        own_rows=own_rows,
        nodes=len(parent_of),
        first=first,
        orphans=orphans,
        cycles=cycles,
        row_node=row_node,
    )


def build_tree(ds: lance.LanceDataset, columns: list[ColumnView], spec: TreeSpec, *, within: Budget, cap: int | None = None) -> DerivedTree:
    """The tree ``spec`` nests, without its labels (:func:`name_tree`), with its orphans, cycles and cuts counted.

    Raises:
        ValidationError: A column the table lacks, one its role cannot read, one column for both id and parent, or a
            parent missing from a parent tree.
    """
    picks = _tree_columns(columns, spec)
    rows = _tree_rows(ds, picks, spec, within, cap)
    if spec.shape is TreeShape.PARENT:
        shaped = _structure(rows, within)
        within.check()
        shaper: _Shaper[str] | _Shaper[int] = _Shaper(_IdNodes(shaped))
        top = _top(shaper)
        _mark_first(top, shaped)
        nodes, roots, orphans, cycles = shaped.nodes, len(shaped.roots) - shaped.orphans, shaped.orphans, shaped.cycles
    else:
        path = _path_nodes(rows, within)
        within.check()
        shaper = _Shaper(path)
        top = _top(shaper)
        nodes, roots, orphans, cycles = len(path.parent), len(path.roots), 0, 0
    within.check()
    if shaper.cut:
        read_summary.cut("nodes a tree draws", f"{TREE_NODES:,}")
    return DerivedTree(
        hierarchy=top,
        diagnostics=TreeDiagnostics(
            extent=rows.extent,
            nodes=nodes,
            roots=roots,
            orphans=orphans,
            cycles=cycles,
            null_rows=rows.null_rows,
            dropped_sizes=rows.dropped_sizes,
            clipped=rows.clipped,
            depth=shaper.depth,
            cut_nodes=shaper.cut,
        ),
    )


def _mark_first(node: TreeNode, shaped: _Structure) -> None:
    """Note on each drawn node of a parent tree one of its rows, which its label is read from."""
    stack = [node]
    while stack:
        here = stack.pop()
        if here.id is not None:
            key = TreeKey.model_validate_json(here.id)
            if key.id is not None:
                here.first = shaped.first.get(key.id)
        stack.extend(here.children or [])


def name_tree(ds: lance.LanceDataset, columns: list[ColumnView], spec: TreeSpec, tree: DerivedTree) -> DerivedTree:
    """``tree`` with each drawn node of a parent tree named by its label column, read for the nodes drawn alone.

    Raises:
        ValidationError: A label column the table lacks or cannot read.
    """
    if spec.shape is TreeShape.PATH or spec.label is None:
        return tree
    label = picked(columns, spec.label, _LABELS, "label")
    nodes: list[TreeNode] = []
    stack = [tree.hierarchy]
    while stack:
        here = stack.pop()
        nodes.append(here)
        stack.extend(here.children or [])
    rowids = sorted({n.first for n in nodes if n.first is not None})
    if not rowids:
        return tree
    projection = {"l": _read_as(label, LABEL_CHARS)}
    found = read_rows(ds, projection, lambda read: _texts_cut(read, projection), pa.array(rowids, pa.uint64()))
    names = found.column("l")
    if pa.types.is_temporal(names.type):  # Python holds no nanosecond, and no year past 9999
        names = _call("replace_substring_regex", names.cast(pa.string()), options=pc.ReplaceSubstringOptions(r"\.0+\b", ""))
    by_row = dict(zip(found.column(ROW_ID).to_pylist(), names.to_pylist(), strict=True))
    for here in nodes:
        name = by_row.get(here.first) if here.first is not None else None
        if name is not None:
            here.name = f"{str(name)[:LABEL_CHARS]} (itself)" if here.name.endswith(" (itself)") else str(name)[:LABEL_CHARS]
    return tree


def tree_members(ds: lance.LanceDataset, columns: list[ColumnView], spec: TreeSpec, key: TreeKey, *, within: Budget) -> tuple[list[int], ReadExtent]:
    """The row ids of the rows the node ``key`` stands for, in the read its tree was drawn from: the rows at or below the
    node (the node alone where ``key.alone``), by the same structure the tree counted them by.

    Raises:
        ValidationError: The key names no node of this kind of tree.
    """
    picks = _tree_columns(columns, spec)
    rows = _tree_rows(ds, picks, spec, within)
    if spec.shape is TreeShape.PATH:
        nodes = _path_nodes(rows, within)
        within.check()
        if key.path is None:
            raise ValidationError("a path tree's node is named by its levels")
        node = nodes.find(key.path)
        if node < 0:
            return [], rows.extent
        inside = nodes.members(node, alone=key.alone)
        return [rowid for rowid, at in zip(rows.rowids, nodes.row_node.tolist(), strict=True) if at >= 0 and inside[at]], rows.extent
    shaped = _structure(rows, within)
    within.check()
    if key.id is None:
        raise ValidationError("a parent tree's node is named by its id")
    target = key.id
    if key.alone:
        wanted = {target}
    else:
        wanted, stack = set(), [target]
        while stack:
            here = stack.pop()
            if here in wanted:
                continue
            wanted.add(here)
            stack.extend(shaped.children.get(here, []))
    return [rowid for rowid, node in zip(rows.rowids, shaped.row_node, strict=True) if node in wanted], rows.extent


# ── A node's rows ────────────────────────────────────────────────────────────────────────────────────────────────


class GraphGrowth(GraphSpec):
    """A graph's set-up, the node to add the neighbours of, and the nodes drawn already."""

    key: NodeKey
    shown: list[NodeKey] = Field(default_factory=list, max_length=5_000)
    limit: int = Field(default=GRAPH_EXPANSION, ge=1, le=GRAPH_EXPANSION)

    def spec(self) -> GraphSpec:
        return GraphSpec.model_validate(self.model_dump(exclude={"key", "shown", "limit"}))


class GraphPathQuery(GraphSpec):
    """A graph's set-up and the two of its nodes to find the paths between, by key."""

    start: NodeKey
    end: NodeKey

    def spec(self) -> GraphSpec:
        return GraphSpec.model_validate(self.model_dump(exclude={"start", "end"}))


class GraphNodeQuery(GraphSpec):
    """A graph's set-up, its nodes by key (one, or a selection's), and which page of the rows naming any of them."""

    key: list[NodeKey] = Field(min_length=1, max_length=GRAPH_EXPANSION)
    offset: int = Field(default=0, ge=0, le=MAX_OFFSET)
    limit: int = Field(default=50, ge=1, le=MAX_PAGE)


class TreeNodeQuery(TreeSpec):
    """A tree's set-up, one of its nodes by key (a :class:`TreeKey` as JSON), and which page of its rows."""

    key: str = Field(min_length=2, max_length=4 * KEY_CHARS + TREE_DEPTH * (SEGMENT_CHARS + 8))
    offset: int = Field(default=0, ge=0, le=MAX_OFFSET)
    limit: int = Field(default=50, ge=1, le=MAX_PAGE)

    def tree_key(self) -> TreeKey:
        """The node this query names.

        Raises:
            ValidationError: The key is not a tree node's key.
        """
        try:
            return TreeKey.model_validate_json(self.key)
        except ValueError as exc:
            raise ValidationError("this is not a tree node's key") from exc


# ── Profile ──────────────────────────────────────────────────────────────────────────────────────────────────────────


class ColumnProfile(BaseModel):
    """What a sample says of one column: enough for the set-up forms to suggest, never to decide."""

    name: str
    kind: ColumnKind
    arrow_type: str
    dim: int | None = None
    #: Distinct values among the sample's, at most :data:`PROFILE_DISTINCT` (``distinct_capped`` says it stopped).
    distinct: int | None = None
    distinct_capped: bool = False
    nulls: int = 0
    #: For a text column: the separator most of its values hold, and the share that hold it.
    separator: str | None = None
    separated: float = 0.0
    #: A few of its values, cut to :data:`LABEL_CHARS`.
    examples: list[str] = Field(default_factory=list)
    #: Other columns of a key kind whose sampled values this column's values are found among, and the share found:
    #: what a parent or a points-to column looks like beside its id.
    refers_to: dict[str, float] = Field(default_factory=dict)
    #: Whether a vector column can place an atlas (its width within :data:`VECTOR_MAX_DIM`).
    projectable: bool = False


class TableProfile(BaseModel):
    table: str
    version: int
    #: When that version was committed, which with its number names it (`workbench.lancekit.introspect.TableAt`).
    committed_at: AwareDatetime
    extent: ReadExtent
    columns: list[ColumnProfile]


def _separator(values: list[str]) -> tuple[str | None, float]:
    if not values:
        return None, 0.0
    best: tuple[str | None, float] = (None, 0.0)
    for sep in SEPARATORS:
        share = sum(1 for v in values if sep in v.strip(sep)) / len(values)
        if share > best[1]:
            best = (sep, share)
    return best


def profile_table(ds: lance.LanceDataset, columns: list[ColumnView], table_name: str, *, within: Budget) -> TableProfile:
    """A sample's view of every column the set-up forms could offer: its kind, distinct values, nulls, a path's
    separator and which key columns it seems to refer to. Only the kinds a set-up weighs are read (text cut at
    :data:`LABEL_CHARS`); a vector is described by its width, which the schema holds."""
    readable = [c for c in columns if c.kind in _PROFILED]
    projection = {f"c{i}": _read_as(c, LABEL_CHARS) for i, c in enumerate(readable)}
    table, extent = read_spread(ds, projection, PROFILE_ROWS, within=within)
    samples: dict[str, set[str]] = {}
    profiles: list[ColumnProfile] = []
    position = {c.name: f"c{i}" for i, c in enumerate(readable)}
    for column in columns:
        profile = ColumnProfile(name=column.name, kind=column.kind, arrow_type=column.arrow_type, dim=column.dim)
        if column.kind is ColumnKind.VECTOR:
            profile.projectable = 2 <= (column.dim or 0) <= VECTOR_MAX_DIM
        if column.name in position:
            values = _column(table, position[column.name])
            profile.nulls = values.null_count
            text = [v for v in _text(values).to_pylist() if v is not None]
            distinct = set(text)
            profile.distinct = min(len(distinct), PROFILE_DISTINCT)
            profile.distinct_capped = len(distinct) > PROFILE_DISTINCT
            profile.examples = sorted(distinct)[:3]
            if column.kind is ColumnKind.TEXT:
                profile.separator, profile.separated = _separator(text)
            if column.kind in _KEYS and len(samples) < PROFILE_KEY_COLUMNS:
                samples[column.name] = distinct
        profiles.append(profile)
    for profile in profiles:
        mine = samples.get(profile.name)
        if not mine:
            continue
        for other, theirs in samples.items():
            if other == profile.name or not theirs:
                continue
            found = len(mine & theirs) / len(mine)
            if found > 0:
                profile.refers_to[other] = round(found, 3)
    return TableProfile(table=table_name, version=int(ds.version), committed_at=committed_at(ds), extent=extent, columns=profiles)


__all__ = [
    "ANSWER_BYTES",
    "VECTOR_MAX_DIM",
    "Abandoned",
    "AtlasSpec",
    "Budget",
    "DerivedGraph",
    "DerivedTree",
    "GraphNodeQuery",
    "GraphShape",
    "GraphSpec",
    "Picks",
    "ReadExtent",
    "TableProfile",
    "TreeKey",
    "TreeNodeQuery",
    "TreeShape",
    "TreeSpec",
    "budget",
    "build_atlas",
    "build_graph",
    "build_tree",
    "graph_body",
    "graph_kept",
    "graph_members",
    "graph_unkept",
    "name_graph",
    "name_tree",
    "pca_2d",
    "picked",
    "profile_table",
    "read_spread",
    "strict_json",
    "tree_json",
    "tree_members",
]
