"""Large reads found, then fetched, as chunks whose ids never change (`docs/design/data-path.md` §8).

A **chunk** is a run of rows of one Lance fragment, read as one named column group. A fragment is Lance's own unit of a
table's rows: a ``uint32`` id given once from the table's maximum and never reused, its data files, and at most one
deletion file (rask's `lance_docs/lance/format/table/index.md:109-114`, `transaction.md:759`). A data file is never
written again (its name is a fresh UUID, `layout.md:192-199`), and a delete writes the fragment a new deletion file under a
new id (`layout.md:203-214`, `index.md:207-226`). So a chunk's id is a digest of exactly what fixes its bytes
(:func:`chunk_id`): the table it lies in, the fragment's id, its data files, its deletion marker, the row range and the
column group. An append adds fragments and changes no existing chunk (`transaction.md:89-92`); a delete on a fragment, an
update that rewrites its columns (`transaction.md:410-412`) or a compaction, which writes new fragments under new ids
(`transaction.md:225-229`), gives the rows it touched new chunks, and the old ids are simply not listed again.

A row range counts the fragment's live rows, as pylance's fragment scanner does: measured on pylance 15.0.0, after row 1
of a five-row fragment is deleted, ``fragment.scanner(offset=1, limit=2)`` reads rows 2 and 3. The deletion marker is part
of the id, so the same range under another deletion file is another chunk.

Finding is the **manifest**: one Arrow row per chunk, version-keyed like any answer (`workbench.lancekit.answers`).
Fetching is one chunk by its id, re-derived from the table the caller opened on every request, so an id grants nothing
and names no bytes the table no longer holds (:func:`require_current`).
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Sequence
from typing import TYPE_CHECKING, Final

import lance
import pyarrow as pa
from lance.fragment import LanceFragment
from pydantic import BaseModel, ConfigDict

from workbench.exceptions import NotFoundError, ValidationError
from workbench.lancekit.read_summary import scan


if TYPE_CHECKING:
    # The compiled module's stub; at run time the class is `lance.schema.LanceField`.
    from lance.lance.schema import LanceField


#: The most rows one chunk holds, chosen once for every table and group. The atlas's points answer about 41 bytes a
#: point (5,977,456 bytes for 145,175 points on the owner's corpus, `docs/PERFORMANCE.md` § The page's store), so a
#: full chunk of them is about 1.3 MB: a few in flight at once fill a page's link, and a corpus of 145,175 points in one
#: fragment is five chunks. A recording's rows (one row per spoken or shown part) rarely number this many for one
#: document, so a recording is mostly one chunk per fragment its rows lie in.
CHUNK_ROWS: Final = 32_768

#: The revision of the code that encodes a chunk, in every chunk's id, so one a browser kept from before the code changed
#: is never taken for the new one: a digest of what the chunks of a few fixed rows hold, which
#: ``test_large_reads_are_found_then_fetched_as_chunks_whose_ids_never_change.py`` makes again and compares.
CHUNK_REVISION: Final = "858444ee589e"

#: How a chunk is sent: its id fixes its bytes, so the person's browser keeps it for a year and never asks again.
LONG_LIVED: Final = {"Cache-Control": "private, max-age=31536000, immutable"}


class TableIdentity(BaseModel):
    """The table a chunk lies in, as an answer's key names it (`workbench.lancekit.answers`): the dataset, the table's
    qualified name and its location. Fragment ids restart in a table made again at the same place, but its data files are
    new UUIDs, so its chunks never share an id with the old table's."""

    model_config = ConfigDict(frozen=True)

    dataset: str
    table: str
    location: str


class ColumnGroup(BaseModel):
    """A named set of columns a chunk is read and encoded as: the descriptor's roles for one view (an atlas space's
    coordinates, keys and channels; a recording's keys, times, text and alignments). Its columns are in the id, so a
    descriptor that changes what a group reads gives its chunks new ids."""

    model_config = ConfigDict(frozen=True)

    name: str
    columns: tuple[str, ...]
    #: The table columns it reads, whose Lance fields (id and type) are part of each chunk's id (:func:`field_marker`).
    reads: tuple[str, ...]


class Span(BaseModel):
    """A run of a fragment's live rows, ``start`` up to ``end``."""

    model_config = ConfigDict(frozen=True)

    fragment: int
    start: int
    end: int


def fragment_marker(fragment: LanceFragment) -> dict[str, object]:
    """What fixes a fragment's rows: its data files (each path and the base it lies under) and its deletion file
    (its id, the version it was written from, its kind, its count and where it lies; an inline vector by its bytes'
    digest), or none."""
    metadata = fragment.metadata
    deletion = metadata.deletion_file
    marker: dict[str, object] | None = None
    if deletion is not None:
        marker = {key: value for key, value in deletion.asdict().items() if key != "inline"}
        if deletion.inline is not None:
            marker["inline"] = hashlib.sha256(bytes(deletion.inline)).hexdigest()
    return {"files": [[f.path, f.base_id, list(f.fields)] for f in metadata.files], "deletion": marker}


def _field(field: LanceField) -> list[object]:
    return [field.name(), field.id(), [_field(child) for child in field.children()]]


def field_marker(ds: lance.LanceDataset, group: ColumnGroup) -> list[list[object]]:
    """The Lance fields ``group`` reads, each its name, field id, type and children's. A rename or a reorder keeps a
    field's id and moves no file (rask's `lance_docs/lance/format/table/schema.md:398-399`; a schema-only Project,
    `transaction.md:315-333`), so two columns swapped by name read other values from the same data files: only the
    ids the names resolve to tell the chunks apart. A type replacement mints a new id (`schema.md:401`)."""
    by_name = {field.name(): field for field in ds.lance_schema.fields()}
    types = {field.name: str(field.type) for field in ds.schema}
    return [[*_field(by_name[name]), types.get(name)] if name in by_name else [name, None] for name in group.reads]


def marker_of_fragment(ds: lance.LanceDataset, fragment: LanceFragment, group: ColumnGroup) -> dict[str, object]:
    """What fixes a chunk's bytes beside its range: the fragment's files and deletion (:func:`fragment_marker`) and the
    fields the group reads (:func:`field_marker`)."""
    return {**fragment_marker(fragment), "fields": field_marker(ds, group)}


def chunk_id(table: TableIdentity, marker: dict[str, object], span: Span, group: ColumnGroup) -> str:
    """The id of ``span``'s rows read as ``group``: a digest of the table, the fragment's id, its data files and deletion
    marker, the row range and the group, and nothing a commit to another fragment moves."""
    parts = [CHUNK_REVISION, table.model_dump(), span.fragment, marker, [span.start, span.end], group.model_dump()]
    return hashlib.sha256(json.dumps(parts, sort_keys=True, separators=(",", ":"), default=str).encode()).hexdigest()[:32]


def split(fragment: int, start: int, end: int) -> list[Span]:
    """``start`` up to ``end`` of ``fragment`` in spans of at most :data:`CHUNK_ROWS`, each starting at a multiple of it
    from ``start``."""
    return [Span(fragment=fragment, start=at, end=min(at + CHUNK_ROWS, end)) for at in range(start, end, CHUNK_ROWS)]


def runs(fragment: int, offsets: Sequence[int]) -> list[Span]:
    """The spans of ``fragment`` covering exactly ``offsets`` (live-row offsets, ascending): each run of consecutive
    offsets, split at :data:`CHUNK_ROWS`."""
    spans: list[Span] = []
    run_start: int | None = None
    previous = -2
    for offset in offsets:
        if offset != previous + 1:
            if run_start is not None:
                spans.extend(split(fragment, run_start, previous + 1))
            run_start = offset
        previous = offset
    if run_start is not None:
        spans.extend(split(fragment, run_start, previous + 1))
    return spans


def live_rows(fragment: LanceFragment) -> int:
    """How many live rows ``fragment`` holds, from what the manifest records of it alone: its physical rows less its
    deletion file's count (rask's `lance_docs/lance/format/table/fragment_metadata.md`, ``physical_rows``; a deletion
    file's ``num_deleted_rows``). Measured on pylance 15.0.0: both are answered with no read of a data or deletion file.
    A deletion file that records no count is read for it."""
    metadata = fragment.metadata
    deletion = metadata.deletion_file
    if metadata.physical_rows is None or (deletion is not None and deletion.num_deleted_rows is None):
        return fragment.count_rows()
    return metadata.physical_rows - (deletion.num_deleted_rows if deletion is not None else 0)


def whole_fragments(ds: lance.LanceDataset) -> list[Span]:
    """Every live row of ``ds``, fragment by fragment, in spans of at most :data:`CHUNK_ROWS`, planned from the manifest's
    fragment metadata with no row read (:func:`live_rows`)."""
    return [span for fragment in ds.get_fragments() for span in split(fragment.fragment_id, 0, live_rows(fragment))]


def live_offsets(ds: lance.LanceDataset, addresses: Sequence[int]) -> dict[int, list[int]]:
    """Row addresses (``fragment << 32 | physical offset``, rask's `lance_docs/lance/format/table/row_id_lineage.md:23`)
    as live-row offsets by fragment: a fragment with no deletion file counts its physical rows; one with a deletion file
    counts only its live ones, read as the fragment's own addresses (no column read)."""
    by_fragment: dict[int, list[int]] = {}
    for address in addresses:
        by_fragment.setdefault(address >> 32, []).append(address & 0xFFFFFFFF)
    out: dict[int, list[int]] = {}
    for fragment_id, physical in by_fragment.items():
        fragment = ds.get_fragment(fragment_id)
        if fragment is None:
            continue
        physical.sort()
        if fragment.metadata.deletion_file is None:
            out[fragment_id] = physical
            continue
        live = scan(fragment, columns=[], with_row_address=True).column("_rowaddr").to_pylist()
        index = {address & 0xFFFFFFFF: at for at, address in enumerate(live)}
        out[fragment_id] = [index[p] for p in physical if p in index]
    return out


def read_span(ds: lance.LanceDataset, span: Span, columns: Sequence[str], *, with_row_id: bool = False) -> pa.Table:
    """``span``'s rows of ``columns``, as Lance reads them (with each row's stable ``_rowid`` where asked)."""
    fragment = ds.get_fragment(span.fragment)
    if fragment is None:
        raise NotFoundError("the chunk is no longer part of the table")
    return scan(fragment, columns=list(columns), offset=span.start, limit=span.end - span.start, with_row_id=with_row_id)


def require_current(ds: lance.LanceDataset, table: TableIdentity, span: Span, group: ColumnGroup, wanted: str) -> None:
    """Refuse a fetch whose id is not ``span``'s as the caller's open of the table reads it now: a range past a chunk's
    size or the fragment's rows, a fragment compacted away, or rows a delete or an update changed since the id was found
    (404, so the page finds again)."""
    if span.start < 0 or span.end <= span.start or span.end - span.start > CHUNK_ROWS:
        raise ValidationError(f"a chunk is a range of 1 to {CHUNK_ROWS} rows")
    fragment = ds.get_fragment(span.fragment)
    if fragment is None or span.end > live_rows(fragment) or chunk_id(table, marker_of_fragment(ds, fragment, group), span, group) != wanted:
        raise NotFoundError("the chunk is no longer part of the table; find its chunks again")


def marker_of(ds: lance.LanceDataset, fragment: int, group: ColumnGroup) -> dict[str, object]:
    """:func:`marker_of_fragment` of ``fragment`` of ``ds``, which the caller's open lists."""
    found = ds.get_fragment(fragment)
    if found is None:
        raise NotFoundError("the chunk is no longer part of the table")
    return marker_of_fragment(ds, found, group)


__all__ = [
    "CHUNK_REVISION",
    "CHUNK_ROWS",
    "LONG_LIVED",
    "ColumnGroup",
    "Span",
    "TableIdentity",
    "chunk_id",
    "field_marker",
    "fragment_marker",
    "live_offsets",
    "live_rows",
    "marker_of",
    "marker_of_fragment",
    "read_span",
    "require_current",
    "runs",
    "split",
    "whole_fragments",
]
