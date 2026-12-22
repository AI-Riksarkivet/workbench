"""A table's rows as a person reads them, from its schema alone: the plain table every dataset can be shown as.

A dataset whose writer stamped no workbench descriptor still has a schema, and Lance answers paging, sorting, a
full-text query and a nearest-neighbour query on its own (pylance 13.0.0 ``LanceDataset.to_table``: ``offset``,
``limit``, ``order_by``, ``full_text_query``, ``nearest``). So the plain view guesses nothing a schema does not say:

- each column is rendered by its Arrow type (:func:`column_kind`): text, numbers, booleans, times, a vector as its
  dimension and its first values, a list or struct as JSON, binary and Lance blobs as their size;
- a column sorts only where Lance orders it (a primitive: numbers, text, booleans, times);
- text search is offered only on a column that carries an inverted index, and similar rows only on a vector column
  that carries a vector index (the table's own ``describe_indices``); nothing builds one;
- a filter names a column, one of the operators its type offers and a value (`viewer.services.row_filters`), and is judged
  by what it reads and holds before it runs;
- every read is bounded at the read (`read_page`, `read_row`): a page's depth, the keys a sort reads, the hits a search
  ranks, each cell's text and list length; a plain binary cell is never read (Lance reads one only whole), and a blob
  cell is sized and sniffed through Lance's blob API, a few bytes at a time, so an image or a recording can be
  previewed through the signed media path.
"""

from __future__ import annotations

import threading
from collections import OrderedDict
from collections.abc import Callable, Mapping
from enum import StrEnum
from typing import Any, Final, cast

import lance
import pyarrow as pa
import pyarrow.compute as pc
from lance import FieldStatistics
from lance.dataset import ColumnOrdering
from pydantic import AwareDatetime, BaseModel, Field

from viewer.api.v1.endpoints.pages import sniff_media_type
from viewer.services.row_filters import MAX_FILTERS, FilterOperator, RowFilter, operators_of, predicate_of, served_by_index
from workbench.arrow_answers import compute, take_matching, with_metadata
from workbench.build_slots import BuildSlots
from workbench.exceptions import NotFoundError, ServiceUnavailableError, UnprocessableError, ValidationError
from workbench.lancekit.answers import CallerGone
from workbench.lancekit.blob_reads import MediaFileMissing, MediaFileUnreadable, open_blob
from workbench.lancekit.blobs import is_blob_field
from workbench.lancekit.catalog import CallTimeoutError, bounded
from workbench.lancekit.confined import OutsideDeclaredMedia
from workbench.lancekit.introspect import TableAt, TableInfo, committed_at, is_text_type
from workbench.lancekit.predicate import and_
from workbench.lancekit.read_at import VersionAt, checkout
from workbench.lancekit.read_summary import cut, scan, scan_batches, unmeasured
from workbench.media.memory import release_memory
from workbench.sources import NamespaceSource, RaskSource, TablesSource


MiB: Final = 1024 * 1024
#: The most rows one page answers.
MAX_PAGE: Final = 200
#: The most hits a text or similarity search ranks, which its pages are cut from.
MAX_HITS: Final = 1000
#: How many rows similar rows are ranked among at least, so a first page knows how many more there are.
SIMILAR_RANKED: Final = 100
#: How much of a text or JSON cell a page shows; the row's detail shows up to :data:`DETAIL_CHARS`.
PAGE_CHARS: Final = 240
DETAIL_CHARS: Final = 65536
#: How many items of a list a read takes.
LIST_ITEMS: Final = 50
#: The deepest a page may start: a page past it reads as many keys as it skips, and a person paging that far is better
#: served by a sort or a search.
MAX_OFFSET: Final = 100_000
#: A sort is a TopK over a read of its WHOLE key column (pylance 15.0.0's plan: ``SortExec: TopK(fetch=offset+limit)``
#: over a ``LanceRead`` of the column; a BTREE on it is not used, measured 2026-12-07), so before it runs its cost is
#: judged and a sort past either bound is refused:
#:
#: - :data:`SORT_READ_BYTES`, what the sort reads: its column's bytes on disk, from the table's own statistics
#:   (``LanceDataset.stats.data_stats``, read from the data files' footers and kept in the session's metadata cache). The
#:   10,000,000-row table's text column (590 MB) sorts in 2.2-2.8 s on a local disk.
#: - :data:`SORT_HELD_BYTES`, what the TopK keeps: ``offset + limit`` rows of :data:`SORT_ROW_FACTOR` times the column's
#:   DECODED width plus :data:`SORT_ROW_OVERHEAD`. The width is Arrow's size of :data:`SORT_SAMPLE_ROWS` evenly spaced
#:   values (a take), kept per table version and column (:func:`decoded_width`); the width on disk is not it, since a
#:   compressible column decodes to many times its size there.
#:
#: Measured 2026-12-07 on pylance 15.0.0 with the media image's allocator settings and this sort's scan options, peak
#: over the process: at offset 0, 88-104 MB on all three corpora below; what each row past it kept, against its decoded
#: width, 451 B over 88 B (10,000,000 rows of text, 5.1 times), 1,474 B over 333 B (1,000,000 rows of 350 characters,
#: 4.4 times) and 11.9 KB over 2,986 B (150,000 rows of repetitive 3,000-character text, 59 MB on disk, 4.0 times). So
#: 104 MB plus what the estimate admits (at most :data:`SORT_HELD_BYTES`, always above what was kept) stays within the
#: sort slot the pod's budget reserves (`viewer.core.config.SORT_SLOT_BYTES`), and one sort runs at a time
#: (:data:`SORT_SLOTS`).
SORT_READ_BYTES: Final = 1024 * 1024 * 1024
SORT_HELD_BYTES: Final = 144 * 1024 * 1024
SORT_ROW_FACTOR: Final = 5
SORT_ROW_OVERHEAD: Final = 128
SORT_SAMPLE_ROWS: Final = 256
#: How many sorts and filtered reads run at once in a pod; one past them is refused with 503 and Retry-After.
SORT_SLOTS: Final = 1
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
#: A filter on a column with no index that answers it reads that column whole where few rows match, so before it runs
#: its cost is judged, as a sort's is, over the columns it reads (:func:`_judged`), a sort's own among them:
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
#:   judged), and with a text search beside it +191 on the 10,000,000 rows: within the sort slot (`viewer.core.config.SORT_SLOT_BYTES`) a filtered read takes too.
FILTER_READ_BYTES: Final = 1024 * 1024 * 1024
FILTER_HELD_BYTES: Final = 192 * 1024 * 1024
#: How many bytes on disk a filter may read to COUNT every row it admits. Past it the scan stops at the page, which says
#: that more rows follow and not how many: over the text above a page of a common word took 14-70 ms and its count 0.9 s,
#: and what is under this bound was counted within 0.2 s from the page cache and is about a second from that disk.
FILTER_COUNT_BYTES: Final = 128 * 1024 * 1024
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
#: How many leading bytes name a binary cell's media type (`pages.sniff_media_type`).
SNIFF_BYTES: Final = 12
#: The index kinds `workbench.lancekit.introspect` names (the type URL's tail, measured on pylance 13.0.0:
#: ``InvertedIndexDetails`` for a full-text index, ``VectorIndexDetails`` for every vector index).
FULL_TEXT_INDEX: Final = "Inverted"
VECTOR_INDEX: Final = "Vector"
#: Lance's own row id: stable across compaction where the table was created with stable row ids, else the row's address
#: at the version read, which is why a row is read back at the version its page named.
ROW_ID: Final = "_rowid"


class ColumnKind(StrEnum):
    TEXT = "text"
    INTEGER = "integer"
    FLOAT = "float"
    DECIMAL = "decimal"
    BOOLEAN = "boolean"
    TIMESTAMP = "timestamp"
    DATE = "date"
    TIME = "time"
    DURATION = "duration"
    VECTOR = "vector"
    JSON = "json"
    BINARY = "binary"
    BLOB = "blob"
    OTHER = "other"


class ColumnView(BaseModel):
    """One column as the plain table shows it, and what can be done with it."""

    name: str
    arrow_type: str
    kind: ColumnKind
    sortable: bool
    #: A full-text index is on this column, so text search may name it.
    text_search: bool
    #: A vector index is on this column, so similar rows may be ranked by it.
    similar: bool
    dim: int | None = None
    #: What a filter may ask of this column (`viewer.services.row_filters.operators_of`).
    operators: list[FilterOperator] = Field(default_factory=list)


class SortOrder(StrEnum):
    ASC = "asc"
    DESC = "desc"


class RowsPage(BaseModel):
    """What a page of rows is cut from, which its answer carries in its metadata's ``page``: the rows themselves are the
    answer's columns (:func:`read_page`)."""

    #: The deepest offset a page may start at (:data:`MAX_OFFSET`).
    max_offset: int = MAX_OFFSET
    table: str
    #: The table's qualified name (``<source>~<namespace>$<table>``), which a signed media item names a cell's table by.
    qualified: str
    version: int
    #: When that version was committed, which with its number names it (`workbench.lancekit.introspect.TableAt`).
    committed_at: AwareDatetime
    columns: list[ColumnView]
    #: How many rows the page is cut from: the table's, those its filters admit, or a search's hits, at most
    #: :data:`MAX_HITS`.
    total: int
    #: Whether ``total`` is all of them. False where a filter's scan stopped at the page (:data:`FILTER_COUNT_BYTES`) and
    #: more rows follow: ``total`` is then the page's end and one more, the least there are.
    counted: bool = True
    offset: int
    limit: int


class RowsQuery(BaseModel):
    """What one page asks: where, how many, in which order, or which search."""

    offset: int = Field(default=0, ge=0, le=MAX_OFFSET)
    limit: int = Field(default=50, ge=1, le=MAX_PAGE)
    sort: str | None = None
    order: SortOrder = SortOrder.ASC
    #: Full-text query over ``column`` (or the first column with a full-text index).
    q: str | None = Field(default=None, min_length=1, max_length=500)
    column: str | None = None
    #: Rank by similarity to this row's value of the vector column ``vector``.
    near: int | None = Field(default=None, ge=0)
    vector: str | None = None
    #: What a row must meet, every one of them.
    filters: tuple[RowFilter, ...] = Field(default=(), max_length=MAX_FILTERS)
    #: The version the page reads; unset, the latest.
    version: VersionAt | None = None

    def words(self) -> list[str]:
        """What the page asks, a phrase each (`workbench.lancekit.read_summary.asked`)."""
        phrases = [asked.words for asked in self.filters]
        if self.q is not None:
            phrases.insert(0, f"“{self.q}”{f' in {self.column}' if self.column else ''}")
        elif self.near is not None:
            phrases.insert(0, f"nearest to row {self.near}{f' by {self.vector}' if self.vector else ''}")
        elif self.sort is not None:
            phrases.append(f"by {self.sort}, {'lowest first' if self.order is SortOrder.ASC else 'highest first'}")
        return [*phrases, f"rows {self.offset + 1} to {self.offset + self.limit}"]


def column_kind(field: pa.Field) -> ColumnKind:
    """How a column is rendered, from its Arrow type alone."""
    kind = ColumnKind.OTHER
    t = field.type
    if is_blob_field(field):
        kind = ColumnKind.BLOB
    elif pa.types.is_fixed_size_list(t) and (pa.types.is_floating(t.value_type) or pa.types.is_integer(t.value_type)):
        kind = ColumnKind.VECTOR
    elif is_text_type(t):
        kind = ColumnKind.TEXT
    elif pa.types.is_boolean(t):
        kind = ColumnKind.BOOLEAN
    elif pa.types.is_integer(t):
        kind = ColumnKind.INTEGER
    elif pa.types.is_floating(t):
        kind = ColumnKind.FLOAT
    elif pa.types.is_decimal(t):
        kind = ColumnKind.DECIMAL
    elif pa.types.is_timestamp(t):
        kind = ColumnKind.TIMESTAMP
    elif pa.types.is_date(t):
        kind = ColumnKind.DATE
    elif pa.types.is_time(t):
        kind = ColumnKind.TIME
    elif pa.types.is_duration(t):
        kind = ColumnKind.DURATION
    elif pa.types.is_binary(t) or pa.types.is_large_binary(t) or pa.types.is_fixed_size_binary(t) or pa.types.is_binary_view(t):
        kind = ColumnKind.BINARY
    elif pa.types.is_nested(t) or pa.types.is_dictionary(t):
        kind = ColumnKind.JSON
    return kind


#: The kinds Lance orders by (a sort over these runs in the scan, ``order_by``).
_SORTABLE: Final = frozenset(
    {
        ColumnKind.TEXT,
        ColumnKind.INTEGER,
        ColumnKind.FLOAT,
        ColumnKind.DECIMAL,
        ColumnKind.BOOLEAN,
        ColumnKind.TIMESTAMP,
        ColumnKind.DATE,
        ColumnKind.TIME,
        ColumnKind.DURATION,
    }
)


def columns_of(schema: pa.Schema, info: TableInfo) -> list[ColumnView]:
    """The table's columns as the plain view shows them, with what the table's own indices allow on each."""
    indexed: dict[str, set[str]] = {}
    for index in info.indexes:
        for name in index.columns:
            indexed.setdefault(name, set()).add(index.index_type)
    views: list[ColumnView] = []
    for field in schema:
        kind = column_kind(field)
        kinds = indexed.get(field.name, set())
        views.append(
            ColumnView(
                name=field.name,
                arrow_type=str(field.type),
                kind=kind,
                sortable=kind in _SORTABLE,
                text_search=kind is ColumnKind.TEXT and FULL_TEXT_INDEX in kinds,
                similar=kind is ColumnKind.VECTOR and VECTOR_INDEX in kinds,
                dim=field.type.list_size if kind is ColumnKind.VECTOR else None,
                operators=operators_of(field),
            )
        )
    return views


def quote_column(name: str) -> str:
    """``name`` as pylance's SQL reads a column: in backticks (`lance_docs/lance/guide/read_and_write.md` § Filter
    push-down). The one quoting every plain door's SQL goes through.

    Raises:
        ValidationError: The name holds a backtick or a period, which pylance's SQL cannot name (a period it reads as a
            nested field, the same page's warning; a backtick ends the quote).
    """
    if "`" in name or "." in name:
        raise ValidationError(f"column {name!r} cannot be named in a filter")
    return f"`{name}`"


def cut_text(quoted: str, chars: int, *, dictionary: bool) -> str:
    """Lance's ``left()`` of the quoted text column ``quoted`` to ``chars``. A dictionary's names are cast to plain text
    first: ``left()`` of a dictionary answers ``string_view``, which Arrow's ``take`` has no kernel for, where ``left()``
    of a ``string`` answers ``string`` (measured on pylance 15.0.0 and pyarrow 25.0.0)."""
    text = f"CAST({quoted} AS STRING)" if dictionary else quoted
    return f"left({text}, {chars})"


def _projection(columns: list[ColumnView], *, chars: int, vectors: bool) -> dict[str, str]:
    """What a read takes of each column, bounded at the read rather than after it: text to ``chars`` (one more, so a
    clipped cell says so), a list to :data:`LIST_ITEMS` items, a blob as its descriptor, a vector whole where ``vectors``
    (a row's detail) and not at all in a page (its dimension is its column's, and a page of 768-wide vectors would be most
    of its bytes), every other column whole, and a plain binary column not at all (Lance reads such a cell only whole:
    measured on pylance 13.0.0, its SQL has no length or prefix of a binary value). A column not read is answered as
    nulls of its own type and named in the page's ``unread`` (:func:`_read`). Columns are quoted with backticks, which
    pylance's SQL reads as identifiers (double quotes it reads as text, measured the same day); a name holding a backtick
    is read whole."""
    projection: dict[str, str] = {}
    for column in columns:
        if column.kind is ColumnKind.BINARY or (column.kind is ColumnKind.VECTOR and not vectors):
            continue
        quoted = f"`{column.name}`" if "`" not in column.name else None
        if quoted and column.kind is ColumnKind.TEXT:
            projection[column.name] = cut_text(quoted, chars + 1, dictionary=column.arrow_type.startswith("dictionary<"))
        elif quoted and column.kind is ColumnKind.JSON and column.arrow_type.startswith(("list<", "large_list<")):
            projection[column.name] = f"array_slice({quoted}, 1, {LIST_ITEMS})"
        else:
            projection[column.name] = quoted or column.name
    return projection


def _named(columns: list[ColumnView], name: str, what: str) -> ColumnView:
    found = next((c for c in columns if c.name == name), None)
    if found is None:
        raise ValidationError(f"the table has no column {name!r} to {what}")
    return found


def _read(ds: lance.LanceDataset, columns: list[ColumnView], projection: dict[str, str], **read: Any) -> pa.Table:
    """``ds`` read through ``projection`` with each row's ``_rowid``, as Lance gives it, and each column it leaves out
    answered as nulls of its own type (:func:`_projection` says which)."""
    table = scan(ds, columns=projection, with_row_id=True, **read)
    for column in columns:
        if column.name not in projection:
            field = ds.schema.field(column.name)
            table = table.append_column(field, pa.nulls(table.num_rows, field.type))
        elif column.kind is ColumnKind.BLOB:
            table = _sized(table, column.name)
    return table


def _sized(table: pa.Table, name: str) -> pa.Table:
    """``table`` with the blob column ``name`` answered as its size alone (``struct<size>``): the rest of Lance's
    descriptor (`lance_docs/lance/format/table/blob.md`) says where the bytes are kept, an external blob's object
    location among it, which a reader is never told; the bytes are reached through the signed media door."""
    index = table.schema.get_field_index(name)
    descriptor = table.column(index).combine_chunks()
    size = descriptor.type.field("size")
    sized = pa.StructArray.from_arrays([descriptor.field("size")], fields=[size], mask=descriptor.is_null())
    return table.set_column(index, pa.field(name, sized.type, nullable=True, metadata=table.schema.field(index).metadata), sized)


def _by_rowid(ds: lance.LanceDataset, columns: list[ColumnView], projection: dict[str, str], rowids: pa.Array) -> pa.Table:
    """The rows ``rowids`` name, read through ``projection``, in that order (a row the table does not hold is left out)."""
    if len(rowids) == 0:
        return _read(ds, columns, projection, limit=0)
    found = _read(ds, columns, projection, filter=f"{ROW_ID} IN ({', '.join(str(int(r)) for r in rowids.to_numpy())})")
    at = compute("index_in", rowids.cast(pa.uint64()), options=pc.SetLookupOptions(value_set=found.column(ROW_ID).combine_chunks()))
    return found.take(at.drop_null())


def _answer(table: pa.Table, page: RowsPage, projection: dict[str, str], **more: object) -> pa.Table:
    unread = [c.name for c in page.columns if c.name not in projection]
    return with_metadata(table, page={**page.model_dump(mode="json"), "unread": unread, **more})


def at_version(ds: lance.LanceDataset, table: str, version: str | None) -> lance.LanceDataset:
    """``ds``, an open of the table as it is now, at ``version`` (`workbench.lancekit.read_at.VersionAt`; its own when
    none is named).

    Raises:
        VersionGoneError: The table holds that version no more, cleaned up or made again
            (`workbench.lancekit.read_at.checkout`): a 410, which a page answers with the status bar's Refresh.
    """
    return ds if version is None else checkout(ds, table, TableAt.parse(version))


def read_page(
    ds: lance.LanceDataset, info: TableInfo, qualified: str, query: RowsQuery, sort_slots: BuildSlots, stop: threading.Event | None = None
) -> pa.Table:
    """One page of ``ds`` as the Arrow Lance reads it: its rows in table order or sorted, a text search's hits, or the
    rows most like one row, each with its ``_rowid`` and, for a search or a ranking, its ``_score`` or ``_distance``; what
    the page is cut from in the metadata's ``page`` (:class:`RowsPage`). The query's filters narrow each of them before it
    is sorted, searched or ranked, so a page holds the best rows they admit (pylance's ``prefilter``).

    Every read is bounded: a page starts no deeper than :data:`MAX_OFFSET`; a sort reads only its key column and row ids
    for the rows it skips, then the page's rows, within its bytes bounds and one of ``sort_slots``; a search or a ranking
    reads at most :data:`MAX_HITS` row ids and scores, then the page's rows; a filtered read is judged before it runs
    (:func:`_judged`), takes one of ``sort_slots`` and ends at :data:`FILTER_SECONDS`, or at its next step once ``stop``
    is set; and each row is read through :func:`_projection`.

    Raises:
        ValidationError: The page asks for what the table cannot answer: a sort on a column Lance does not order or past
            its bytes bounds (:func:`_require_sort_within`), text search where no full-text index is, similar rows where
            no vector index is; or its filters read or hold more than their bounds (:func:`_judged`).
        UnprocessableError: A filter names no column of the table, or an operator or a value its column does not take.
        BuildsBusy: Every sort slot is taken (503 with Retry-After).
        CallerGone: ``stop`` was set: nobody waits for the page.
        ServiceUnavailableError: A filtered read ran past :data:`FILTER_SECONDS`.
        NotFoundError: The row similar rows are asked for is not in the table.
    """
    columns = columns_of(ds.schema, info)
    projection = _projection(columns, chars=PAGE_CHARS, vectors=False)
    page = RowsPage(
        table=info.name,
        qualified=qualified,
        version=int(ds.version),
        committed_at=committed_at(ds),
        columns=columns,
        total=0,
        offset=query.offset,
        limit=query.limit,
    )
    where = _where(ds.schema, columns, query.filters)
    if query.q is not None:
        searchable = [c for c in columns if c.text_search]
        target = _named(columns, query.column, "search") if query.column else (searchable[0] if searchable else None)
        if target is None or not target.text_search:
            raise ValidationError("text search needs a full-text index, and this table has none on that column")
        ranked = _hits(
            ds,
            info,
            query,
            where,
            sort_slots,
            stop,
            columns=["_score"],
            full_text_query={"query": query.q, "columns": [target.name]},
            limit=MAX_HITS,
        )
        return _ranked(ds, page, projection, columns, ranked, "_score", query)
    if query.near is not None:
        vector = _named(columns, query.vector or "", "rank similar rows by") if query.vector else next((c for c in columns if c.similar), None)
        if vector is None or not vector.similar:
            raise ValidationError("similar rows need a vector index, and this table has none on that column")
        seed = scan(ds, columns=[vector.name], filter=f"{ROW_ID} = {int(query.near)}", with_row_id=True, limit=1)
        if seed.num_rows == 0 or not seed.column(vector.name)[0].is_valid:
            raise NotFoundError(f"row {query.near} holds no {vector.name!r} to compare with")
        ranked = _hits(
            ds,
            info,
            query,
            where,
            sort_slots,
            stop,
            columns=["_distance"],
            nearest={
                "column": vector.name,
                "q": seed.column(vector.name).combine_chunks().values,
                "k": min(MAX_HITS, max(SIMILAR_RANKED, query.offset + query.limit) + 1),
            },
        )
        ranked = ranked.filter(compute("not_equal", ranked.column(ROW_ID), pa.scalar(query.near, pa.uint64())))
        return _ranked(ds, page, projection, columns, ranked, "_distance", query)
    sort = None if query.sort is None else _named(columns, query.sort, "sort by")
    if sort is not None and not sort.sortable:
        raise ValidationError(f"column {sort.name!r} holds {sort.kind} values, which Lance does not order")
    if where:
        read = _judged(ds, info, query)
        rowids, page.total, page.counted = in_scan_slot(sort_slots, stop, lambda check: _admitted(ds, where, query, read <= FILTER_COUNT_BYTES, check))
        return _answer(_by_rowid(ds, columns, projection, rowids), page, projection)
    page.total = ds.count_rows()
    if sort is None:
        return _answer(_read(ds, columns, projection, offset=query.offset, limit=query.limit), page, projection)
    _require_sort_within(ds, sort.name, page.total, query)
    with sort_slots.acquire():
        try:
            keys = scan(
                ds,
                columns=[sort.name],
                offset=query.offset,
                limit=query.limit,
                order_by=[ColumnOrdering(sort.name, ascending=query.order is SortOrder.ASC)],
                with_row_id=True,
                **SCAN_OPTIONS,
            )
        finally:
            release_memory()
    return _answer(_by_rowid(ds, columns, projection, keys.column(ROW_ID).combine_chunks()), page, projection)


def _require_sort_within(ds: lance.LanceDataset, name: str, rows: int, query: RowsQuery) -> None:
    """Refuse a sort by ``name`` that would read or keep more than its bounds (:data:`SORT_READ_BYTES`,
    :data:`SORT_HELD_BYTES`), judged from the table's own statistics before anything is read.

    Raises:
        ValidationError: The column's bytes on disk pass :data:`SORT_READ_BYTES`, or the rows the page's TopK keeps pass
            :data:`SORT_HELD_BYTES`; the message names the bound and the table's figure.
    """
    field = ds.lance_schema.field(name)
    if field is None:
        raise ValidationError(f"the table has no column {name!r} to sort by")
    on_disk = bytes_on_disk(ds)[field.id()]
    if on_disk > SORT_READ_BYTES:
        raise ValidationError(
            f"sorting by {name!r} reads its whole column, {on_disk:,} bytes on disk, past the {SORT_READ_BYTES:,}-byte bound a sort may read; "
            "search or page it unsorted instead"
        )
    held = (query.offset + query.limit) * (SORT_ROW_FACTOR * decoded_width(ds, name, rows) + SORT_ROW_OVERHEAD)
    if held > SORT_HELD_BYTES:
        raise ValidationError(
            f"a page sorted by {name!r} at offset {query.offset:,} keeps about {held:,} bytes of its rows, past the {SORT_HELD_BYTES:,}-byte bound "
            "a sort may keep; ask for a page nearer the start"
        )


def bytes_on_disk(ds: lance.LanceDataset) -> dict[int, int]:
    """Each field id's bytes in the table's data files, from the table's own statistics."""
    # pylance 15.0.0 annotates `fields` as one FieldStatistics; it is a list of them, one per field id (measured).
    stats = cast("list[FieldStatistics]", ds.stats.data_stats().fields)
    return {stat.id: stat.bytes_on_disk for stat in stats}


def _where(schema: pa.Schema, columns: list[ColumnView], filters: tuple[RowFilter, ...]) -> str:
    """The one Lance predicate ``filters`` make, every one of them met; empty for none.

    Raises:
        UnprocessableError: One names no column of the table, or an operator or a value its column does not take.
    """
    named = {column.name for column in columns}
    clauses = []
    for asked in filters:
        if asked.column not in named:
            raise UnprocessableError(f"the table has no column {asked.column!r} to filter by")
        clauses.append(predicate_of(asked, schema.field(asked.column), quote_column(asked.column)))
    return and_(*clauses)


def _judged(ds: lance.LanceDataset, info: TableInfo, query: RowsQuery) -> int:
    """How many bytes on disk ``query``'s filters read where nothing stops them early, a sort's column among them,
    judged from the table's statistics and a sample of a text column's width before the read runs. A column an index
    answers (`viewer.services.row_filters.served_by_index`) is read for the rows the index does not cover alone.

    Raises:
        ValidationError: It reads more than :data:`FILTER_READ_BYTES`, or holds more than :data:`FILTER_HELD_BYTES`; the
            message names the bound, the figure and what would help.
    """
    rows = ds.count_rows()
    covered = {index.name: index.num_rows_indexed for index in ds.describe_indices()}
    unread: dict[str, int] = {}
    for asked in query.filters:
        field = ds.schema.field(asked.column)
        over = [index for index in info.indexes if index.columns == [asked.column] and served_by_index(asked, field, {index.index_type})]
        left = max(0, rows - max((covered.get(index.name, 0) for index in over), default=0))
        unread[asked.column] = max(unread.get(asked.column, 0), left)
    if query.sort is not None:
        unread[query.sort] = rows
    helps = "an index on the column (N-gram for contains, B-tree or bitmap for the rest) would answer it, or filter by another column"
    read = require_read_within(ds, unread, doing="filtering", may="a filter may read", helps=helps)
    together = max((fragment.metadata.physical_rows for fragment in ds.get_fragments()), default=0)
    held = sum(_held_width(ds, name, rows) * min(left, together) for name, left in unread.items() if left)
    if query.sort is not None:
        held += (query.offset + query.limit) * (SORT_ROW_FACTOR * _held_width(ds, query.sort, rows) + SORT_ROW_OVERHEAD)
    if held > FILTER_HELD_BYTES:
        raise ValidationError(
            f"filtering holds about {held:,} bytes of {_scanned(unread)} at once, past the {FILTER_HELD_BYTES:,}-byte bound a filter may hold; {helps}"
        )
    return read


def _scanned(unread: Mapping[str, int]) -> str:
    return " and ".join(repr(name) for name, left in unread.items() if left)


def require_read_within(ds: lance.LanceDataset, unread: Mapping[str, int], *, doing: str, may: str, helps: str) -> int:
    """How many bytes on disk a scan of ``unread`` reads, each column's name with how many of its rows no index answers,
    judged from the table's own statistics before it runs: the one bound every read with no index to answer it is held
    to, a filter's columns and a ranking's vectors alike (:data:`FILTER_READ_BYTES`).

    Raises:
        ValidationError: It is more; the message names what was ``doing`` it, the bound (``may``), the figure and what
            ``helps``.
    """
    rows, on_disk = ds.count_rows(), bytes_on_disk(ds)
    read = sum(
        on_disk.get(field.id(), 0) * left // max(1, rows) for name, left in unread.items() if left and (field := ds.lance_schema.field(name)) is not None
    )
    if read > FILTER_READ_BYTES:
        raise ValidationError(f"{doing} reads {_scanned(unread)} whole, {read:,} bytes on disk, past the {FILTER_READ_BYTES:,}-byte bound {may}; {helps}")
    return read


def _held_width(ds: lance.LanceDataset, name: str, rows: int) -> int:
    """The bytes a scan holds per value of column ``name``: a fixed-width type's own, a blob's descriptor, a text's as a
    sample of it decodes (:func:`decoded_width`)."""
    field = ds.schema.field(name)
    if is_blob_field(field):
        return BLOB_DESCRIPTOR_BYTES
    if is_text_type(field.type):
        return decoded_width(ds, name, rows)
    t = field.type
    return t.list_size * t.value_type.bit_width // 8 if pa.types.is_fixed_size_list(t) else max(1, t.bit_width // 8)


def in_scan_slot[T](
    slots: BuildSlots,
    stop: threading.Event | None,
    read: Callable[[Callable[[], None]], T],
    *,
    doing: str = "filtering",
    helps: str = "filter by a column with an index",
) -> T:
    """``read``, a read that scans what no index answers, in one of ``slots`` and for at most :data:`FILTER_SECONDS`. It is handed a check that
    ends it between two steps once nobody waits for it. The slot is the read's own: a step past the deadline keeps it
    until Lance answers, so no second read's memory is added to its.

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
        with slots.acquire():
            try:
                return read(check)
            finally:
                release_memory()

    try:
        return bounded(held, timeout=FILTER_SECONDS)
    except CallTimeoutError as exc:
        late.set()
        raise ServiceUnavailableError(f"{doing} took longer than {FILTER_SECONDS:g} s and was stopped; {helps}") from exc


def _hits(ds: lance.LanceDataset, info: TableInfo, query: RowsQuery, where: str, slots: BuildSlots, stop: threading.Event | None, **search: Any) -> pa.Table:
    """The row ids and scores of a text search or a ranking, among the rows ``where`` admits."""
    search |= {"with_row_id": True, "disable_scoring_autoprojection": True}
    if not where:
        return scan(ds, **search)
    _judged(ds, info, query.model_copy(update={"sort": None}))
    return in_scan_slot(slots, stop, lambda _: scan(ds, filter=where, prefilter=True, **search, **SCAN_OPTIONS))


def _admitted(ds: lance.LanceDataset, where: str, query: RowsQuery, count: bool, check: Callable[[], None]) -> tuple[pa.Array, int, bool]:
    """The row ids of ``query``'s page of the rows ``where`` admits, how many it admits, and whether that is all of them.

    The filter's columns are scanned in table order, :data:`FILTER_STEP_ROWS` rows' fragments at a time, and unless the
    rows are to be counted the scan stops at the batch that shows one row past the page (``to_table(limit=)`` reads on:
    `viewer.api.v1.endpoints.browse`). A sorted page is always counted, since a sort reads every row's key anyway, and is
    then Lance's own TopK over the rows the filter admits."""
    need = query.offset + query.limit
    window: list[pa.Array] = [pa.array([], pa.uint64())]
    seen = 0
    for fragments in _steps(ds):
        for batch in scan_batches(ds, columns=[], filter=where, with_row_id=True, fragments=fragments, **SCAN_OPTIONS):
            check()
            first, last = max(0, query.offset - seen), min(batch.num_rows, need - seen)
            if first < last and query.sort is None:
                window.append(batch.column(ROW_ID).slice(first, last - first))
            seen += batch.num_rows
            if seen > need and not count and query.sort is None:
                cut("count of a filter's rows", f"{FILTER_COUNT_BYTES // MiB} MiB on disk")
                return pa.concat_arrays(window), need + 1, False
        check()
    if query.sort is None or seen <= query.offset:
        return pa.concat_arrays(window), seen, True
    keys = scan(
        ds,
        columns=[query.sort],
        filter=where,
        offset=query.offset,
        limit=query.limit,
        order_by=[ColumnOrdering(query.sort, ascending=query.order is SortOrder.ASC)],
        with_row_id=True,
        **SCAN_OPTIONS,
    )
    return keys.column(ROW_ID).combine_chunks(), seen, True


def _steps(ds: lance.LanceDataset) -> list[list[lance.LanceFragment]]:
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
    """The bytes Arrow holds per value of column ``name`` once decoded, from :data:`SORT_SAMPLE_ROWS` evenly spaced rows
    (one take), kept per table version and column for the process (a version's values never change)."""
    key = (ds.uri, TableAt.of(ds), name)
    with _widths_lock:
        if (kept := _widths.get(key)) is not None:
            _widths.move_to_end(key)
            return kept
    if rows == 0:
        return 0
    taken = min(rows, SORT_SAMPLE_ROWS)
    unmeasured()  # A take reports no bytes.
    sample = ds.take([i * (rows - 1) // max(1, taken - 1) for i in range(taken)], columns=[name])
    width = -(-sample.nbytes // max(1, sample.num_rows))
    with _widths_lock:
        _widths[key] = width
        while len(_widths) > WIDTHS_KEPT:
            _widths.popitem(last=False)
    return width


def page_of_rowids(ds: lance.LanceDataset, info: TableInfo, qualified: str, rowids: pa.Array, offset: int, limit: int, **more: object) -> pa.Table:
    """One page of the rows ``rowids`` name, in that order: what a view's node lists, read through the plain rows' own
    projection; ``more`` joins the metadata's ``page``."""
    columns = columns_of(ds.schema, info)
    page = RowsPage(
        table=info.name,
        qualified=qualified,
        version=int(ds.version),
        committed_at=committed_at(ds),
        columns=columns,
        total=len(rowids),
        offset=offset,
        limit=limit,
    )
    projection = _projection(columns, chars=PAGE_CHARS, vectors=False)
    return _answer(_by_rowid(ds, columns, projection, rowids.slice(offset, limit)), page, projection, **more)


def _ranked(
    ds: lance.LanceDataset, page: RowsPage, projection: dict[str, str], columns: list[ColumnView], ranked: pa.Table, score: str, query: RowsQuery
) -> pa.Table:
    """A search's or a ranking's page: the hits' count, and the page's rows read by row id in rank order, each with the
    score Lance ranked it by, as Lance computed it."""
    page.total = ranked.num_rows
    if ranked.num_rows >= MAX_HITS:
        cut("hits a search ranks", f"{MAX_HITS:,}")
    window = ranked.slice(query.offset, query.limit)
    found = _by_rowid(ds, columns, projection, window.column(ROW_ID).combine_chunks())
    scores = take_matching(found, found.column(ROW_ID), window, window.column(ROW_ID)).column(score)
    return _answer(found.append_column(window.schema.field(score), scores), page, projection)


def read_row(ds: lance.LanceDataset, info: TableInfo, qualified: str, rowid: int, source: RaskSource | NamespaceSource | TablesSource) -> pa.Table:
    """One row as the Arrow Lance reads it: every column through :func:`_projection` with text to :data:`DETAIL_CHARS`,
    and in the metadata, beside its ``page``, the ``media`` type of each blob cell whose first bytes name one, read
    through Lance's blob API as a size and a :data:`SNIFF_BYTES` range, never whole. A plain binary cell is neither sized
    nor previewed: Lance reads one only whole, and a blob cell whose media its source does not admit or that is not there
    is named no type (`workbench.lancekit.blob_reads`).

    Raises:
        NotFoundError: The table holds no such row at this version.
    """
    columns = columns_of(ds.schema, info)
    projection = _projection(columns, chars=DETAIL_CHARS, vectors=True)
    found = _by_rowid(ds, columns, projection, pa.array([rowid], pa.uint64()))
    if found.num_rows == 0:
        raise NotFoundError(f"no row {rowid} in table {info.name!r} at version {ds.version}")
    media: dict[str, str] = {}
    for column in columns:
        if column.kind is not ColumnKind.BLOB or not found.column(column.name)[0].is_valid:
            continue
        try:
            blob = open_blob(ds, column.name, rowid, source)
        except (MediaFileMissing, MediaFileUnreadable, OutsideDeclaredMedia):
            # The row is still read; the cell's preview is signed through `/api/signed-media`, which says why.
            continue
        if blob is None:
            continue
        try:
            sniffed = sniff_media_type(blob.read_range(0, min(SNIFF_BYTES, blob.size())))
        finally:
            blob.close()
        if sniffed != "application/octet-stream":
            media[column.name] = sniffed
    page = RowsPage(table=info.name, qualified=qualified, version=int(ds.version), committed_at=committed_at(ds), columns=columns, total=1, offset=0, limit=1)
    return with_metadata(_answer(found, page, projection), media=media)


__all__ = [
    "MAX_OFFSET",
    "MAX_PAGE",
    "ROW_ID",
    "ColumnKind",
    "ColumnView",
    "RowsPage",
    "RowsQuery",
    "SortOrder",
    "at_version",
    "bytes_on_disk",
    "column_kind",
    "columns_of",
    "cut_text",
    "in_scan_slot",
    "page_of_rowids",
    "quote_column",
    "read_page",
    "read_row",
    "require_read_within",
]
