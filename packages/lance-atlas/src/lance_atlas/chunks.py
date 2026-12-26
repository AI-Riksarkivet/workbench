"""Large reads found, then fetched, as chunks whose ids never change.

A **chunk** is a run of rows of one Lance fragment, read as one named column group. A fragment is Lance's own unit of a
table's rows: a ``uint32`` id given once from the table's maximum and never reused, its data files, and at most one
deletion file (Lance's documentation, `format/table/index.md:109-114`, `transaction.md:759`). A data file is never
written again (its name is a fresh UUID, `layout.md:192-199`), and a delete writes the fragment a new deletion file under a
new id (`layout.md:203-214`, `index.md:207-226`). So a chunk's id is a digest of exactly what fixes its bytes
(:func:`chunk_ids`): the table it lies in, the fragment's id, its data files, its deletion marker, the row range and the
column group. An append adds fragments and changes no existing chunk (`transaction.md:89-92`); a delete on a fragment, an
update that rewrites its columns (`transaction.md:410-412`) or a compaction, which writes new fragments under new ids
(`transaction.md:225-229`), gives the rows it touched new chunks, and the old ids are simply not listed again.

A row range counts the fragment's live rows, as pylance's fragment scanner does: measured on pylance 15.0.0, after row 1
of a five-row fragment is deleted, ``fragment.scanner(offset=1, limit=2)`` reads rows 2 and 3. The deletion marker is part
of the id, so the same range under another deletion file is another chunk.

Finding is the **manifest**: one Arrow row per chunk, the same bytes for as long as the table version stands.
Fetching is one chunk by its id, re-derived from the table the caller opened on every request, so an id grants nothing
and names no bytes the table no longer holds (:func:`require_current`).
"""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Iterable, Sequence
from typing import TYPE_CHECKING, Final

import lance
from lance.fragment import LanceFragment
from pydantic import BaseModel, ConfigDict

from lance_atlas.errors import GoneError, RangeError
from lance_atlas.reads import Reads


if TYPE_CHECKING:
    # The compiled module's stub; at run time the class is `lance.schema.LanceField`.
    from lance.lance.schema import LanceField


#: The most rows one chunk holds, chosen once for every table and group. The atlas's points answer about 41 bytes a
#: point (5,977,456 bytes for 145,175 points measured), so a
#: full chunk of them is about 1.3 MB: a few in flight at once fill a page's link, and a corpus of 145,175 points in one
#: fragment is five chunks. A recording's rows (one row per spoken or shown part) rarely number this many for one
#: document, so a recording is mostly one chunk per fragment its rows lie in.
CHUNK_ROWS: Final = 32_768

#: The revision of the code that encodes a chunk, in every chunk's id, so one a browser kept from before the code changed
#: is never taken for the new one: a digest of what the chunks of a few fixed rows hold, which
#: ``test_large_reads_are_found_then_fetched_as_chunks_whose_ids_never_change.py`` makes again and compares.
CHUNK_REVISION: Final = "ae4472f1d9c1"


_ID: Final = re.compile("[0-9a-f]{32}")
_GONE: Final = "the chunk is no longer part of the table; find its chunks again"


class TableIdentity(BaseModel):
    """The table a chunk lies in: its location, and what the app calls its dataset and the table where it has names for
    them. Fragment ids restart in a table made again at the same place, but its data files are new UUIDs, so its chunks
    never share an id with the old table's."""

    model_config = ConfigDict(frozen=True)

    dataset: str = ""
    table: str = ""
    location: str


class ColumnGroup(BaseModel):
    """A named set of columns a chunk is read and encoded as: the roles of one view (an atlas space's coordinates, keys
    and channels; a recording's keys, times, text and alignments). Its columns are in the id, so a view that comes to read
    others gives its chunks new ids."""

    model_config = ConfigDict(frozen=True)

    name: str
    columns: tuple[str, ...]
    #: The table columns it reads, whose Lance fields (id and type) are part of each chunk's id (:func:`_field_marker`).
    reads: tuple[str, ...]


class Span(BaseModel):
    """A run of a fragment's live rows, ``start`` up to ``end``."""

    model_config = ConfigDict(frozen=True)

    fragment: int
    start: int
    end: int


def _fragment_marker(fragment: LanceFragment) -> dict[str, object]:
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


def _field_marker(ds: lance.LanceDataset, group: ColumnGroup) -> list[list[object]]:
    """The Lance fields ``group`` reads, each its name, field id, type and children's. A rename or a reorder keeps a
    field's id and moves no file (Lance's documentation, `format/table/schema.md:398-399`; a schema-only Project,
    `transaction.md:315-333`), so two columns swapped by name read other values from the same data files: only the
    ids the names resolve to tell the chunks apart. A type replacement mints a new id (`schema.md:401`)."""
    by_name = {field.name(): field for field in ds.lance_schema.fields()}
    types = {field.name: str(field.type) for field in ds.schema}
    return [[*_field(by_name[name]), types.get(name)] if name in by_name else [name, None] for name in group.reads]


def chunk_ids(ds: lance.LanceDataset, table: TableIdentity, spans: Iterable[Span], group: ColumnGroup) -> list[str]:
    """The id of each of ``spans``' rows read as ``group``: a digest of the table, the fragment's id, its data files and
    deletion marker, the fields the group reads, the row range and the group, and nothing a commit to another fragment
    moves.

    Raises:
        GoneError: ``ds`` lists no such fragment.
    """
    fields = _field_marker(ds, group)
    read_as = group.model_dump()
    markers: dict[int, dict[str, object]] = {}
    ids: list[str] = []
    for span in spans:
        if (marker := markers.get(span.fragment)) is None:
            fragment = ds.get_fragment(span.fragment)
            if fragment is None:
                raise GoneError(_GONE)
            marker = markers[span.fragment] = {**_fragment_marker(fragment), "fields": fields}
        parts = [CHUNK_REVISION, table.model_dump(), span.fragment, marker, [span.start, span.end], read_as]
        ids.append(hashlib.sha256(json.dumps(parts, sort_keys=True, separators=(",", ":"), default=str).encode()).hexdigest()[:32])
    return ids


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
    deletion file's count (Lance's documentation, `format/table/fragment_metadata.md`, ``physical_rows``; a deletion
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


def live_offsets(ds: lance.LanceDataset, addresses: Sequence[int], reads: Reads) -> dict[int, list[int]]:
    """Row addresses (``fragment << 32 | physical offset``, Lance's documentation, `format/table/row_id_lineage.md:23`)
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
        live = reads.scan(fragment, columns=[], with_row_address=True).column("_rowaddr").to_pylist()
        index = {address & 0xFFFFFFFF: at for at, address in enumerate(live)}
        out[fragment_id] = [index[p] for p in physical if p in index]
    return out


def require_current(ds: lance.LanceDataset, table: TableIdentity, span: Span, group: ColumnGroup, wanted: str) -> LanceFragment:
    """The fragment ``span`` lies in, where ``wanted`` is its id as ``ds``, the caller's own open of the table, lists it now.

    Raises:
        RangeError: The range is empty or longer than a chunk, the fragment is a number none has, or ``wanted`` is no id.
        GoneError: The fragment was compacted away, or a delete or an update changed the rows since the id was found.
    """
    if span.start < 0 or span.end <= span.start or span.end - span.start > CHUNK_ROWS:
        raise RangeError(f"a chunk is a range of 1 to {CHUNK_ROWS} rows")
    if not 0 <= span.fragment < 2**32:
        raise RangeError("a fragment is numbered from 0 to 2^32-1")
    if _ID.fullmatch(wanted) is None:
        raise RangeError("a chunk's id is 32 hexadecimal digits")
    fragment = ds.get_fragment(span.fragment)
    if fragment is None or span.end > live_rows(fragment) or chunk_ids(ds, table, [span], group) != [wanted]:
        raise GoneError(_GONE)
    return fragment


__all__ = [
    "CHUNK_REVISION",
    "CHUNK_ROWS",
    "ColumnGroup",
    "Span",
    "TableIdentity",
    "chunk_ids",
    "live_offsets",
    "live_rows",
    "require_current",
    "runs",
    "split",
    "whole_fragments",
]
