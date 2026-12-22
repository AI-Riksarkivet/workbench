"""Document-chunk endpoints — a document's rows found then fetched as chunks (`viewer.services.find_fetch`), and per-row
alignments.

The row table, identity keys, time columns, body column, and
alignments column all resolved from the dataset descriptor: rows come from
``declared.search.row_table``, ordering is by ``declared.time.start`` (identity
keys as tiebreaker), the body column is ``declared.display.body``, and the
alignments column is the ``alignments`` capability's column part. Sync handlers
→ threadpool (the Lance reads are blocking).
"""

import logging
from collections.abc import Callable
from typing import Annotated

import pyarrow as pa
from fastapi import APIRouter, Path, Query, Response
from pydantic import BaseModel, ConfigDict

from viewer.api.security import READS_DATASET, CallerDep
from viewer.schemas.chunks import ChunkAlignments
from viewer.services import find_fetch
from viewer.services.alignments import parse_alignments_json
from viewer.services.find_fetch import (
    CHUNK_REVISION,
    LONG_LIVED,
    ColumnGroup,
    Span,
    TableIdentity,
    chunk_id,
    live_offsets,
    marker_of,
    read_span,
    require_current,
    runs,
)
from workbench.arrow_answers import CLOSED_TEXT, arrow_body, arrow_bytes_answer, compute, with_metadata
from workbench.exceptions import NotFoundError
from workbench.lancekit.answers import AnswerKey, IfNoneMatch, answer_bytes, dataset_of, keyed_reads, request_digest
from workbench.lancekit.descriptor import Declared
from workbench.lancekit.keys import chunk_key_filter, validate_doc_key
from workbench.lancekit.predicate import eq
from workbench.lancekit.read_at import AtParam
from workbench.lancekit.read_summary import asked, scan
from workbench.lancekit.registry import DatasetHandle, table_dataset
from workbench.media.deps import DatasetParam, StateDep
from workbench.media.state import AppState, dataset_handle


logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["chunks"])


def alignments_binding(declared: Declared) -> tuple[str, str] | None:
    """(table, column) of the alignments capability, or None when undeclared."""
    target = declared.capabilities.get("alignments")
    if not target:
        return None
    table, _, column = target.partition(".")
    return (table, column) if column else None


class _Parts(BaseModel):
    """What a document's chunks read and answer: the row table, its columns, the order and the alignments' name."""

    model_config = ConfigDict(frozen=True)

    table: str
    columns: tuple[str, ...]
    order: tuple[str, ...]
    start: str | None
    end: str | None
    alignments: str | None
    group: ColumnGroup


class _PartsChunk(BaseModel):
    """One chunk of a document's rows: its body, its rows, and the time they span (``None`` where none is declared)."""

    model_config = ConfigDict(frozen=True)

    body: bytes
    rows: int
    t_start: float | None
    t_end: float | None


def _parts(handle: DatasetHandle) -> _Parts:
    """The descriptor's roles a recording's rows are read as: the row table's keys beside the doc key, its time, its
    body and its alignments (those it holds)."""
    declared = handle.declared
    if declared.search is None:
        raise NotFoundError("no row table declared for dataset")
    row_table = declared.search.row_table
    info = handle.descriptor.tables.get(row_table)
    if info is None:
        raise NotFoundError("row table missing from dataset")
    present = {c.name for c in info.columns}
    identity = declared.identity
    keys = [f for f in identity.key_fields if f != identity.doc_key]
    time_cols = [declared.time.start, declared.time.end] if declared.time else []
    align = alignments_binding(declared)
    align_col = align[1] if align is not None and align[0] == row_table else None
    wanted = [*keys, *time_cols, declared.display.body, align_col]
    columns = tuple(c for c in dict.fromkeys(wanted) if c is not None and c in present)
    # Ordered by the declared start (key fields are source-assigned ids, not sequential indexes, so they only break ties).
    order = tuple(c for c in [*time_cols[:1], *keys] if c in columns)
    alignments = align_col if align_col in columns else None
    start = time_cols[0] if time_cols and time_cols[0] in columns else None
    end = time_cols[1] if time_cols and time_cols[1] in columns else None
    group = ColumnGroup(name="parts", columns=(*columns, *(f"order:{c}" for c in order), f"alignments:{alignments}"), reads=columns)
    return _Parts(table=row_table, columns=columns, order=order, start=start, end=end, alignments=alignments, group=group)


def _encode(parts: _Parts, rows: pa.Table) -> _PartsChunk:
    """A chunk's rows ordered by the declared start, the alignments column answered as ``alignments`` (its own type), and
    the time they span."""
    if parts.order:
        rows = rows.sort_by([(c, "ascending") for c in parts.order])
    if parts.alignments is not None and parts.alignments != "alignments":
        rows = rows.rename_columns(["alignments" if name == parts.alignments else name for name in rows.column_names])

    def bound(column: str | None, kernel: str) -> float | None:
        if column is None or rows.num_rows == 0:
            return None
        value = compute(kernel, rows.column(column)).as_py()
        return None if value is None else float(value)

    return _PartsChunk(body=arrow_body(rows), rows=rows.num_rows, t_start=bound(parts.start, "min"), t_end=bound(parts.end or parts.start, "max"))


def _parts_chunk(state: AppState, table: TableIdentity, chunk: str, build: Callable[[], _PartsChunk]) -> _PartsChunk:
    """A chunk of a document's rows, built once and kept by its id in the pod's answers."""
    key = AnswerKey(dataset=table.dataset, reads=(), request=request_digest("parts-chunk", chunk))
    return state.answers.get_or_build(key, build, lambda c: len(c.body) + 128)


@router.get("/doc-chunks/{doc_id}", dependencies=[READS_DATASET])
def doc_chunks(
    caller: CallerDep, doc_id: str, state: StateDep, dataset: DatasetParam = None, at: AtParam = None, if_none_match: IfNoneMatch = None
) -> Response:
    """Find a document's rows: the manifest, one Arrow row per chunk (`docs/design/data-path.md` §8.3), each a run of the
    row table's rows that are all this document's, fetched by id from ``/doc-chunks/{doc}/{chunk}``.

    Each row names a chunk's ``id``, ``fragment``, row range (``start``, ``end``), ``rows``, ``group`` and ``bytes``, and
    the time its rows span (``t_start``, the least declared start; ``t_end``, the greatest declared end; null with no
    time declared); the rows are in order of ``t_start``, and ``doc_id`` rides in the metadata. Versioned like every
    answer (`workbench.lancekit.answers`), after the caller's own open of the row table; each chunk is built once and kept
    by its id. A document's rows lie where its writer put them, so one written in one go is one chunk per fragment."""
    handle = dataset_handle(state, dataset, caller, at=at)
    doc_id = validate_doc_key(handle.declared, doc_id)
    parts = _parts(handle)
    asked(f"the rows of the document {doc_id}")
    opened, key = keyed_reads(handle, [parts.table], "doc-chunks-manifest", doc_id, CHUNK_REVISION, find_fetch.CHUNK_ROWS)
    ds = opened[parts.table]
    table = TableIdentity(dataset=dataset_of(handle), table=handle.qualified_table(parts.table), location=ds.uri)
    doc_key = handle.declared.identity.doc_key

    def build() -> bytes:
        addresses = scan(ds, columns=[], filter=eq(doc_key, doc_id), with_row_address=True).column("_rowaddr").to_pylist()
        listed: list[tuple[str, Span, _PartsChunk]] = []
        for fragment, offsets in sorted(live_offsets(ds, addresses).items()):
            for span in runs(fragment, offsets):
                cid = chunk_id(table, marker_of(ds, fragment, parts.group), span, parts.group)
                listed.append((cid, span, _parts_chunk(state, table, cid, lambda span=span: _encode(parts, read_span(ds, span, parts.columns)))))
        listed.sort(key=lambda item: (item[2].t_start is None, item[2].t_start or 0.0, item[1].fragment, item[1].start))
        manifest = pa.table(
            {
                "id": pa.array([c for c, _, _ in listed], pa.string()),
                "fragment": pa.array([s.fragment for _, s, _ in listed], pa.uint32()),
                "start": pa.array([s.start for _, s, _ in listed], pa.uint32()),
                "end": pa.array([s.end for _, s, _ in listed], pa.uint32()),
                "rows": pa.array([b.rows for _, _, b in listed], pa.uint32()),
                "group": pa.array([parts.group.name] * len(listed), pa.string()).dictionary_encode().cast(CLOSED_TEXT),
                "bytes": pa.array([len(b.body) for _, _, b in listed], pa.uint32()),
                "t_start": pa.array([b.t_start for _, _, b in listed], pa.float64()),
                "t_end": pa.array([b.t_end for _, _, b in listed], pa.float64()),
            }
        )
        return arrow_body(with_metadata(manifest, doc_id=doc_id))

    return answer_bytes(state.answers, key, if_none_match, build)


@router.get("/doc-chunks/{doc_id}/{chunk}", dependencies=[READS_DATASET])
def doc_chunk(
    caller: CallerDep,
    doc_id: str,
    chunk: Annotated[str, Path(pattern=r"^[0-9a-f]{32}$")],
    state: StateDep,
    fragment: Annotated[int, Query(ge=0, lt=2**32)],
    start: Annotated[int, Query(ge=0, lt=2**32)],
    end: Annotated[int, Query(ge=1, le=2**32)],
    dataset: DatasetParam = None,
    at: AtParam = None,
) -> Response:
    """Fetch one chunk of a document's rows by its id: one Arrow IPC stream of the row table's own types (the keys beside
    the doc key, the declared time, the body and ``alignments``), ordered by the declared start. Sent ``private, max-age``
    of a year and ``immutable``: the id fixes the bytes. Read as the caller on every fetch, and the id derived again from
    the fragment their open holds (404 where the table no longer holds it: the page finds again)."""
    handle = dataset_handle(state, dataset, caller, at=at)
    validate_doc_key(handle.declared, doc_id)
    parts = _parts(handle)
    asked(f"rows {start + 1} to {end} of fragment {fragment}")
    ds = handle.dataset(parts.table)
    table = TableIdentity(dataset=dataset_of(handle), table=handle.qualified_table(parts.table), location=ds.uri)
    span = Span(fragment=fragment, start=start, end=end)
    require_current(ds, table, span, parts.group, chunk)
    built = _parts_chunk(state, table, chunk, lambda: _encode(parts, read_span(ds, span, parts.columns)))
    return arrow_bytes_answer(built.body, headers=LONG_LIVED)


@router.get("/chunk-alignments/{doc_id}/{group_id}/{chunk_id}", dependencies=[READS_DATASET])
def chunk_alignments(
    caller: CallerDep,
    doc_id: str,
    group_id: int,
    chunk_id: int,
    state: StateDep,
    dataset: DatasetParam = None,
    at: AtParam = None,
) -> ChunkAlignments:
    """Per-token alignments for one chunk — lazy-fetched by the player when a hit is
    opened. Search results omit the multi-KB alignments blob (it was ~93% of the
    payload and only the selected hit renders it), so the player fetches the real
    array here on demand. The path params map positionally onto the descriptor's
    identity key fields (doc key first); no alignments capability → always ``[]``.
    """
    handle = dataset_handle(state, dataset, caller, at=at)
    declared = handle.declared
    doc_id = validate_doc_key(declared, doc_id)
    binding = alignments_binding(declared)
    if binding is None:
        return ChunkAlignments()
    table, column = binding
    asked(f"word timings of {doc_id} / {group_id} / {chunk_id}")
    info = handle.descriptor.tables.get(table)
    if info is None or info.column(column) is None:
        return ChunkAlignments()
    found = scan(table_dataset(handle, table), columns=[column], filter=chunk_key_filter(declared, doc_id, (group_id, chunk_id)), limit=1)
    return ChunkAlignments(alignments=parse_alignments_json(found.column(column)[0].as_py()) if found.num_rows else [])
