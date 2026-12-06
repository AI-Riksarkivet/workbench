"""Atlas endpoints — serve the precomputed 2-D projection for the map view.

The projection spaces come from ``declared.atlas`` (each naming its x/y/cluster
columns and source table), so nothing here knows the corpus:

* ``GET /status?space=`` — which declared spaces are built (x column has
  non-null rows), and how many rows carry the requested one.
* ``GET /points?space=`` — find: the manifest of the space's points, one Arrow row
  per chunk (`viewer.services.find_fetch`), version-keyed and revalidated by ETag.
* ``GET /points/{chunk}`` — fetch: one chunk of points by its id (f16 coords,
  per-point keys, ``DICTIONARY<int32, utf8>`` channels, int64 ``rowid``, per-doc
  labels in ``docFiles``), kept by the browser for good. Serialization lives in
  :mod:`viewer.services.points`.
* ``GET /chunk/..`` / ``POST /chunks`` — full hits for one chunk / a lasso
  selection (detail pane + playback), the latter addressed by ``_rowid``.
* ``POST /chunks/by-key`` — the same full hits addressed BY KEY, for callers
  that hold a descriptor key-path rather than a row address. A labelling task
  is exactly that: ``_rowid`` is only stable for the table version it was read
  at, so a task cannot carry one (#60).
"""

import json
import logging
from collections.abc import Callable
from typing import Annotated

import lance
import pyarrow as pa
import pyarrow.compute as pc
from fastapi import APIRouter, Path, Query, Response

from viewer.api.security import READS_DATASET, CallerDep
from viewer.api.v1.endpoints.chunks import alignments_binding
from viewer.api.v1.endpoints.system import DURATION_COLUMN
from viewer.schemas.atlas import AtlasStatusResponse, ChunkKeys, ChunkRowIds
from viewer.services import find_fetch
from viewer.services.find_fetch import CHUNK_REVISION, LONG_LIVED, Span, TableIdentity, chunk_id, marker_of, read_span, require_current, whole_fragments
from viewer.services.points import PointsChunk, encode_points, points_plan
from workbench.arrow_answers import (
    CLOSED_TEXT,
    arrow_answer,
    arrow_body,
    arrow_bytes_answer,
    binary_columns,
    compute,
    key_of,
    null_columns,
    take_matching,
    with_metadata,
)
from workbench.exceptions import NotFoundError, ValidationError
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.answers import UNKEPT, AnswerKey, IfNoneMatch, answer_bytes, dataset_of, keyed_reads, request_digest
from workbench.lancekit.descriptor import AtlasSpace, Declared
from workbench.lancekit.document_fields import attach_document_fields, document_only_fields
from workbench.lancekit.keys import FRAME_INDEX_COLUMN, chunk_key_filter, validate_doc_key
from workbench.lancekit.predicate import or_
from workbench.lancekit.registry import DatasetHandle, table_dataset
from workbench.media.deps import DatasetParam, StateDep
from workbench.media.state import AppState, dataset_handle


logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/atlas", tags=["atlas"])

#: Rows per caption-attach scan when decorating a selection with frame captions.
_FRAME_CAPTION_BATCH_SIZE = 500

SpaceParam = Annotated[str | None, Query(description="Projection space to read (first declared when omitted).")]


def _space(declared: Declared, name: str | None) -> AtlasSpace:
    """Resolve a declared atlas space by name (None → the first declared)."""
    if not declared.atlas:
        raise NotFoundError("no atlas spaces declared for dataset")
    if name is None:
        return declared.atlas[0]
    space = next((s for s in declared.atlas if s.name == name), None)
    if space is None:
        known = "|".join(s.name for s in declared.atlas)
        raise ValidationError(f"unknown space ({known})")
    return space


def _built_rows(ds: lance.LanceDataset, space: AtlasSpace) -> int:
    """Non-null projected rows — the 'is this space built?' signal. Descriptor
    validation guarantees the columns exist, so presence alone can't gate."""
    if space.x not in ds.schema.names:
        return 0
    return ds.count_rows(filter=f"{space.x} IS NOT NULL")


@router.get("/status", dependencies=[READS_DATASET])
def atlas_status(caller: CallerDep, state: StateDep, space: SpaceParam = None, dataset: DatasetParam = None) -> AtlasStatusResponse:
    """Which projection spaces are built, plus the requested space's row count.

    ``spaces`` always reports every declared space's built-ness (so the UI can
    gate its toggle); ``projected``/``rows`` reflect the requested ``space``
    (the single-space fields beside the per-space map).
    """
    handle = dataset_handle(state, dataset, caller)
    declared = handle.declared
    requested = _space(declared, space)
    datasets: dict[str, lance.LanceDataset] = {}
    rows_by_space: dict[str, int] = {}
    for s in declared.atlas:
        if s.table not in datasets:
            datasets[s.table] = table_dataset(handle, s.table)
        rows_by_space[s.name] = _built_rows(datasets[s.table], s)
    rows = rows_by_space[requested.name]
    return AtlasStatusResponse(
        projected=rows > 0,
        rows=rows,
        space=requested.name,
        spaces={name: n > 0 for name, n in rows_by_space.items()},
    )


@router.get("/points", dependencies=[READS_DATASET])
def atlas_points_manifest(
    caller: CallerDep,
    state: StateDep,
    space: SpaceParam = None,
    dataset: DatasetParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """Find a space's points: the manifest, one Arrow row per chunk (`docs/design/data-path.md` §8.3), which the map
    fetches by id from ``/points/{chunk}`` as its view needs them.

    Each row names a chunk's ``id``, its ``fragment``, its row range (``start``, ``end``), its ``points``, its
    ``group``, its ``bytes`` on the wire and the box its points lie in as drawn (``min_x``, ``min_y``, ``max_x``,
    ``max_y``); the metadata carries the ``space``, the ``count`` of points and each channel's ``labels`` (JSON: every
    label the chunks hold, in table order), which a chunk's own dictionary is read against. Versioned like every answer
    (`workbench.lancekit.answers`): reached only after the caller's own open of the table, tagged by its version, 304
    while it stands. Each chunk is built once and kept by its id, so a commit plans again only the chunks it added."""
    declared, requested, ds, key, handle = _read_as_caller(state, caller, space, dataset)
    table = _identity(handle, requested.table, ds)
    return answer_bytes(state.answers, key, if_none_match, lambda: _manifest(state, table, declared, requested, ds))


@router.get("/points/{chunk}", dependencies=[READS_DATASET])
def atlas_points_chunk(
    caller: CallerDep,
    state: StateDep,
    chunk: Annotated[str, Path(pattern=r"^[0-9a-f]{32}$")],
    fragment: Annotated[int, Query(ge=0, lt=2**32)],
    start: Annotated[int, Query(ge=0, lt=2**32)],
    end: Annotated[int, Query(ge=1, le=2**32)],
    space: SpaceParam = None,
    dataset: DatasetParam = None,
) -> Response:
    """Fetch one chunk of a space's points by its id: one Arrow IPC stream (float16 ``x``/``y``, the identity keys,
    ``rowid``, the ``doc`` dictionary, the ``cluster`` codes and the channels, each dictionary the chunk's own; the doc
    labels in ``docFiles``). Sent ``private, max-age`` of a year and ``immutable``: the id fixes the bytes.

    Read as the caller on every fetch, like any read: the dataset resolved and the table opened as them (a refusal
    is theirs, whatever id they name), and the id derived again from the fragment that open holds, so an id the table no
    longer holds (a delete or an update on its fragment, a compaction) is a 404 and the page finds again."""
    handle = dataset_handle(state, dataset, caller)
    declared = handle.declared
    requested = _space(declared, space)
    ds = handle.dataset(requested.table)
    table = _identity(handle, requested.table, ds)
    plan = points_plan(declared, requested, ds.schema)
    span = Span(fragment=fragment, start=start, end=end)
    require_current(ds, table, span, plan.group, chunk)
    built = _points_chunk(state, table, chunk, lambda: encode_points(plan, ds.schema, read_span(ds, span, plan.read, with_row_id=True)))
    return arrow_bytes_answer(built.body, headers=LONG_LIVED)


def _identity(handle: DatasetHandle, table: str, ds: lance.LanceDataset) -> TableIdentity:
    return TableIdentity(dataset=dataset_of(handle), table=handle.qualified_table(table), location=ds.uri)


def _points_chunk(state: AppState, table: TableIdentity, chunk: str, build: Callable[[], PointsChunk]) -> PointsChunk:
    """A chunk of points, built once and kept by its id in the pod's answers (its id fixes its bytes, so no version is
    in its key)."""
    key = AnswerKey(dataset=table.dataset, reads=(), request=request_digest("atlas-points-chunk", chunk))
    return state.answers.get_or_build(key, build, lambda c: len(c.body) + 256)


def _manifest(state: AppState, table: TableIdentity, declared: Declared, space: AtlasSpace, ds: lance.LanceDataset) -> bytes:
    """The manifest of ``space``'s points in ``ds``: each chunk planned from the fragments the open lists, built once
    by its id (an append builds only its own), and listed where it holds a point."""
    plan = points_plan(declared, space, ds.schema)
    listed: list[tuple[str, Span, PointsChunk]] = []
    for span in whole_fragments(ds):
        cid = chunk_id(table, marker_of(ds, span.fragment, plan.group), span, plan.group)
        built = _points_chunk(state, table, cid, lambda span=span: encode_points(plan, ds.schema, read_span(ds, span, plan.read, with_row_id=True)))
        if built.rows > 0:
            listed.append((cid, span, built))
    labels: dict[str, list[str]] = {out: [] for out, _ in plan.channels}
    for _, _, built in listed:
        for name, values in built.labels.items():
            seen = labels.setdefault(name, [])
            seen.extend(v for v in values if v not in seen)
    manifest = pa.table(
        {
            "id": pa.array([c for c, _, _ in listed], pa.string()),
            "fragment": pa.array([s.fragment for _, s, _ in listed], pa.uint32()),
            "start": pa.array([s.start for _, s, _ in listed], pa.uint32()),
            "end": pa.array([s.end for _, s, _ in listed], pa.uint32()),
            "points": pa.array([b.rows for _, _, b in listed], pa.uint32()),
            "group": pa.array([plan.group.name] * len(listed), pa.string()).dictionary_encode().cast(CLOSED_TEXT),
            "bytes": pa.array([len(b.body) for _, _, b in listed], pa.uint32()),
            "min_x": pa.array([b.min_x for _, _, b in listed], pa.float32()),
            "min_y": pa.array([b.min_y for _, _, b in listed], pa.float32()),
            "max_x": pa.array([b.max_x for _, _, b in listed], pa.float32()),
            "max_y": pa.array([b.max_y for _, _, b in listed], pa.float32()),
        }
    )
    return arrow_body(with_metadata(manifest, space=space.name, count=str(sum(b.rows for _, _, b in listed)), labels=labels))


def _read_as_caller(
    state: AppState, caller: LakehouseCaller, space: str | None, dataset: str | None
) -> tuple[Declared, AtlasSpace, lance.LanceDataset, AnswerKey, DatasetHandle]:
    """The caller's own read of the space's table: resolved, opened and counted as them, or their refusal."""
    handle = dataset_handle(state, dataset, caller)
    declared = handle.declared
    requested = _space(declared, space)
    opened, key = keyed_reads(handle, [requested.table], "atlas-manifest", requested.name, CHUNK_REVISION, find_fetch.CHUNK_ROWS)
    ds = opened[requested.table]
    if _built_rows(ds, requested) == 0:
        raise ValidationError(f"{requested.name} 2D projection not built yet")
    return declared, requested, ds, key, handle


def hit_tables(handle: DatasetHandle) -> list[str]:
    """Every table a hit door reads: the row table, and the document and caption tables its hits are completed from
    (`finalize_hits`), so a commit to any of them changes the key of what it answers."""
    declared = handle.declared
    tables = [declared.search.row_table] if declared.search is not None else []
    if declared.document is not None:
        tables.append(declared.document.table)
    captions = declared.capabilities.get("captions")
    if captions:
        tables.append(captions.partition(".")[0])
    return [name for name in dict.fromkeys(tables) if name in handle.descriptor.tables]


def hit_columns(declared: Declared, present: set[str]) -> list[str]:
    """Full-hit projection for the detail pane — every declared display-worthy
    field that exists on the row table (matches the search hit shape)."""
    time_cols = [declared.time.start, declared.time.end] if declared.time else []
    align = alignments_binding(declared)
    row_table = declared.search.row_table if declared.search else None
    align_col = align[1] if align is not None and align[0] == row_table else None
    filterable = declared.search.filterable if declared.search else []
    wanted = [
        *declared.identity.key_fields,
        *declared.display.title,
        *time_cols,
        DURATION_COLUMN,
        declared.display.body,
        declared.display.caption,
        *[m.field for m in declared.display.metadata],
        *filterable,
        align_col,
    ]
    return [c for c in dict.fromkeys(wanted) if c is not None and c in present]


def read_hits(
    handle: DatasetHandle,
    ds: lance.LanceDataset,
    columns: list[str],
    *,
    filter: str | pc.Expression | None = None,
    text_max: int | None = None,
    limit: int | None = None,
    offset: int | None = None,
) -> pa.Table:
    """The hit doors' one read of corpus rows, as the Arrow Lance gives them (`finalize_hits` then completes them).

    A text cell is cut at the read to ``text_max`` characters where one is given (Lance's ``left()``, so a long cell is
    never read whole), and a binary cell is never read: its column is answered as nulls of its own type and named under
    ``binary`` in the metadata (a listing cannot show bytes, and the item's own door reads the row in full)."""
    schema = ds.schema
    binary = [c for c in binary_columns(schema) if c in columns]
    read = [name for name in columns if name not in binary]
    projection: list[str] | dict[str, str] = read
    if text_max is not None:
        # Backquoted, as pylance's SQL names a column (`plain_rows._projection`); a name holding a backtick is read whole.
        projection = {
            name: f"left(`{name}`, {text_max})" if _is_text(schema.field(name)) and "`" not in name else (f"`{name}`" if "`" not in name else name)
            for name in read
        }
    table = ds.to_table(columns=projection, filter=filter, limit=limit, offset=offset)
    for name in binary:
        table = table.append_column(schema.field(name), pa.nulls(table.num_rows, schema.field(name).type))
    metadata: dict[str, object] = {}
    if binary:
        metadata["binary"] = binary
    if text_max is not None:
        metadata["cut_at"] = str(text_max)
    return with_metadata(table, **metadata) if metadata else table


def _is_text(field: pa.Field) -> bool:
    return pa.types.is_string(field.type) or pa.types.is_large_string(field.type) or pa.types.is_string_view(field.type)


def finalize_hits(handle: DatasetHandle, rows: pa.Table) -> pa.Table:
    """The hit doors' one completion of corpus rows, as Arrow operations over the table read: the alignments column
    answered as ``alignments`` (its own type; the browser parses a row's when it opens it), the titles and details only
    the document table holds joined on, and the frame captions attached, each with its table's own type. What is joined
    on is listed as the row table's own cells are (:func:`_listed`)."""
    declared = handle.declared
    align = alignments_binding(declared)
    if align is not None and align[1] in rows.column_names and align[1] != "alignments":
        # `rename_columns` drops the schema's metadata, which says what the read cut and left unread.
        renamed = rows.rename_columns(["alignments" if name == align[1] else name for name in rows.column_names])
        rows = renamed.replace_schema_metadata(rows.schema.metadata)
    rows = _attach_document_fields(handle, rows)
    return _listed(_attach_frame_captions(handle, rows))


def _listed(rows: pa.Table) -> pa.Table:
    """``rows`` with every text cell cut to the ``cut_at`` its read was cut to and every binary cell answered as nulls of
    its own type and named under ``binary``, the cells joined on from other tables as the row table's own
    (:func:`read_hits`): a listing shows no bytes and no text past its cut, wherever a cell was read."""
    metadata = rows.schema.metadata or {}
    binary: list[str] = json.loads(metadata.get(b"binary", b"[]"))
    joined = [name for name in binary_columns(rows.schema) if name not in binary]
    rows = null_columns(rows, joined)
    cut = metadata.get(b"cut_at")
    if cut is not None:
        for index, field in enumerate(rows.schema):
            if _is_text(field):
                rows = rows.set_column(index, field, compute("utf8_slice_codeunits", rows.column(index), options=pc.SliceOptions(0, int(cut))))
    return with_metadata(rows, binary=[*binary, *joined]) if joined else rows


def _attach_document_fields(handle: DatasetHandle, rows: pa.Table) -> pa.Table:
    """Join onto each row the titles and details only its document's table holds (`workbench.lancekit.document_fields`),
    so an item is called by its document's title where only that table names it. A failed read leaves them out and is
    logged, as the captions are."""
    declared = handle.declared
    binding, search = declared.document, declared.search
    if binding is None or search is None or rows.num_rows == 0:
        return rows
    fields = document_only_fields(declared, handle.descriptor.tables, search.row_table)
    if not fields:
        return rows
    try:
        documents = table_dataset(handle, binding.table)
        # A binary detail is never read (Lance reads such a cell only whole): it is joined on as nulls (`_listed`).
        binary = [name for name in binary_columns(documents.schema) if name in fields]
        rows = attach_document_fields(documents, declared.identity.doc_key, [f for f in fields if f not in binary], rows)
    except Exception:
        logger.warning("document fields attach failed", exc_info=True)
        return rows
    for name in binary:
        field = documents.schema.field(name)
        rows = rows.append_column(field, pa.nulls(rows.num_rows, field.type))
    return rows


def _attach_frame_captions(handle: DatasetHandle, rows: pa.Table) -> pa.Table:
    """Attach each chunk's representative-frame (``frame_idx=0``) caption from the declared ``captions`` capability:
    captions live on the frames table, not the row table. One read per ``_FRAME_CAPTION_BATCH_SIZE`` documents, asked as
    an Arrow expression over the frame table's own key type; a no-op when the capability, table, or column is absent
    (captions are decorative, never a reason to fail)."""
    declared = handle.declared
    target = declared.capabilities.get("captions")
    if not target or rows.num_rows == 0:
        return rows
    table, _, column = target.partition(".")
    info = handle.descriptor.tables.get(table)
    if not column or info is None or info.column(column) is None:
        return rows
    identity = declared.identity
    key_fields = list(identity.key_fields)
    if any(k not in rows.column_names for k in key_fields):
        return rows
    caption_key = declared.display.caption or column
    try:
        ds = table_dataset(handle, table)
        docs = compute("unique", rows.column(identity.doc_key).drop_null()).cast(ds.schema.field(identity.doc_key).type)
        read: list[pa.Table] = []
        for start in range(0, len(docs), _FRAME_CAPTION_BATCH_SIZE):
            # One `doc IN (...)` read over the matched documents' frame-0 rows, not a per-hit OR-of-ANDs: membership is
            # a hash lookup (~2.4x faster, measured); the exact chunks are then matched by their whole key.
            wanted = pc.field(identity.doc_key).isin(docs.slice(start, _FRAME_CAPTION_BATCH_SIZE)) & (pc.field(FRAME_INDEX_COLUMN) == 0)
            read.append(ds.to_table(columns=[*key_fields, column], filter=wanted))
        frames = pa.concat_tables(read) if read else ds.schema.empty_table().select([*key_fields, column])
        captions = take_matching(rows, key_of(rows, key_fields), frames, key_of(frames, key_fields)).column(column)
    except Exception:
        logger.warning("frame caption attach failed", exc_info=True)
        return rows
    field = pa.field(caption_key, captions.type)
    index = rows.schema.get_field_index(caption_key)
    return rows.set_column(index, field, captions) if index >= 0 else rows.append_column(field, captions)


@router.get("/chunk/{doc_id}/{group_id}/{chunk_id}", dependencies=[READS_DATASET])
def atlas_chunk(
    caller: CallerDep,
    state: StateDep,
    doc_id: str,
    group_id: int,
    chunk_id: int,
    dataset: DatasetParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """Full hit for one chunk (detail pane + playback), looked up by key: one Arrow IPC stream of one row, tagged by the
    tables read (`workbench.lancekit.answers`). The path params map positionally onto the descriptor's identity key
    fields."""
    handle = dataset_handle(state, dataset, caller)
    declared = handle.declared
    doc_id = validate_doc_key(declared, doc_id)
    if declared.search is None:
        raise NotFoundError("no row table declared for dataset")
    row_table = declared.search.row_table
    opened, key = keyed_reads(handle, [row_table, *hit_tables(handle)], "atlas-chunk", doc_id, group_id, chunk_id)

    def build() -> bytes:
        ds = opened[row_table]
        columns = hit_columns(declared, set(ds.schema.names))
        rows = read_hits(handle, ds, columns, filter=chunk_key_filter(declared, doc_id, (group_id, chunk_id)), limit=1)
        if rows.num_rows == 0:
            raise NotFoundError("chunk not found")
        return arrow_body(finalize_hits(handle, rows))

    return answer_bytes(state.answers, key, if_none_match, build)


@router.post("/chunks/by-key", dependencies=[READS_DATASET])
def atlas_chunks_by_key(caller: CallerDep, state: StateDep, body: ChunkKeys, dataset: DatasetParam = None) -> Response:
    """Full hits for rows addressed BY KEY — the join a labelling queue needs (#60).

    ``POST /chunks`` beside this is cheaper and stays the right door for anything that came from
    /points: the atlas hands back the very ``_rowid``s it was given. A TASK cannot use it. A task
    carries the descriptor key-path it was sent with, and a row address is only stable for the
    table version it was read at — so a task minted last week holds no usable ``_rowid``, and the
    queue could show a task's KEYS but never the row behind them ("filter to the 1890s" was
    unanswerable for exactly this reason).

    One OR-ed predicate rather than N round trips: the queue joins a PAGE of tasks at a time, and
    a request per row would put 50 sequential fetches behind every page turn. Capped at the same
    1000 as the rowid door — the table render budget is the same budget.

    Rows are returned UNORDERED and possibly SHORT: a key whose row was deleted, or which belongs
    to a different dataset, simply does not come back. The caller re-associates by key and must
    treat a missing row as "no corpus columns for this task" rather than an error — a task can
    legitimately outlive the row it points at, and #37 already made that a first-class state.

    The answer is one Arrow IPC stream whose metadata carries ``key_fields`` beside the rows. Re-associating requires
    reading each row's own key back out of it (order cannot be trusted), which means knowing WHICH columns form the key —
    and a caller holding a task has no reason to have fetched the descriptor.
    """
    handle = dataset_handle(state, dataset, caller)
    declared = handle.declared
    if declared.search is None:
        raise NotFoundError("no row table declared for dataset")
    key_fields = list(declared.identity.key_fields)
    wanted = body.keys[:1000]
    ds = table_dataset(handle, declared.search.row_table)
    columns = hit_columns(declared, set(ds.schema.names))
    if not wanted:
        rows = read_hits(handle, ds, columns, limit=0)
    else:
        # `validate_doc_key` per key, not once: the doc key is the only free-text part of the address,
        # and it is what `chunk_key_filter` escapes into the predicate.
        rows = read_hits(handle, ds, columns, filter=or_(*(chunk_key_filter(declared, validate_doc_key(declared, k.doc_id), k.keys) for k in wanted)))
    return arrow_answer(with_metadata(finalize_hits(handle, rows), key_fields=key_fields), headers=UNKEPT)


@router.post("/chunks", dependencies=[READS_DATASET])
def atlas_chunks(caller: CallerDep, state: StateDep, body: ChunkRowIds, dataset: DatasetParam = None) -> Response:
    """Full hits for a lasso/box/legend selection, addressed by ``_rowid``: one Arrow IPC stream of the rows as read, with
    the row table's own types, kept nowhere (a POST, untagged: `workbench.lancekit.answers.UNKEPT`).

    A flat ``_rowid IN (...)`` predicate lets Lance fetch exactly the selected
    rows by address (~one random-access take, not a filtered full scan), so a
    1000-point selection resolves in a few ms instead of seconds. Addresses are
    stable for the served table version; stale ids simply don't match. Capped at
    1000 (the table render budget); the full selection still drives map dimming.
    """
    handle = dataset_handle(state, dataset, caller)
    declared = handle.declared
    if declared.search is None:
        raise NotFoundError("no row table declared for dataset")
    rowids = body.rowids[:1000]
    ds = table_dataset(handle, declared.search.row_table)
    columns = hit_columns(declared, set(ds.schema.names))
    if not rowids:
        return arrow_answer(finalize_hits(handle, read_hits(handle, ds, columns, limit=0)), headers=UNKEPT)
    csv = ",".join(str(int(r)) for r in rowids)
    return arrow_answer(finalize_hits(handle, read_hits(handle, ds, columns, filter=f"_rowid IN ({csv})")), headers=UNKEPT)
