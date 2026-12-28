"""Atlas endpoints — serve the precomputed 2-D projection for the map view.

The projection spaces come from ``declared.atlas`` (each naming its x/y/cluster
columns and source table), so nothing here knows the corpus:

* ``GET /status?space=`` — which declared spaces are built (x column has
  non-null rows), and how many rows carry the requested one.
* ``GET /points?space=`` — find: the manifest of the space's points, one Arrow row
  per chunk (`lance_atlas`, `docs/design/data-path.md` §8), planned from the table's fragment metadata
  and zone maps with no row read, version-keyed and revalidated by ETag.
* ``GET /sample?space=`` — a bounded sample of the space's points, evenly spaced over
  its rows, which a page draws first where a space is past what it reads whole.
* ``GET /points/{chunk}`` — fetch: one chunk of points by its id (their coordinates,
  per-point keys, ``DICTIONARY<int32, utf8>`` channels, int64 ``rowid``, per-doc
  labels in ``docFiles``), kept by the browser for good.
* ``GET /distribution?space=&column=`` — how one column's values are spread over the
  space's whole table, and ``POST`` over a selection's points, by row id, in the steps of that.
* ``GET /matches?space=&q=&filter=`` — every point whose item the words find and the filters admit, as a set of
  row ids (`viewer.services.matches`).
* ``POST /chunks`` — full hits for a lasso selection, addressed by ``_rowid``.
* ``POST /chunks/by-key`` — the same full hits addressed BY KEY, for callers
  that hold a descriptor key-path rather than a row address. A labelling task
  is exactly that: ``_rowid`` is only stable for the table version it was read
  at, so a task cannot carry one (#60).
"""

import json
import logging
import sys
import threading
import uuid
from collections.abc import Callable, Sequence
from contextlib import suppress
from typing import Annotated

import lance
import pyarrow as pa
from fastapi import APIRouter, Path, Query, Request, Response
from starlette.concurrency import run_in_threadpool

from lance_atlas import POINT_BYTES, Atlas, ChunkRef, Distribution, chunks
from viewer.api.dependencies import ScanSlotsDep
from viewer.api.security import READS_DATASET, CallerDep, SettingsDep
from viewer.api.v1.endpoints.chunks import alignments_binding
from viewer.api.v1.endpoints.system import DURATION_COLUMN
from viewer.core.config import ViewerSettings
from viewer.schemas.atlas import AtlasStatusResponse, ChunkKeys, ChunkRowIds, SelectedPoints
from viewer.services.atlas_reads import LONG_LIVED, READS, AcceptEncoding, as_accepted, as_problems, counted, described_space, packed, table_identity
from viewer.services.derived_views import ATLAS_POINTS
from viewer.services.matches import every_match, match_body
from viewer.services.plain_rows import at_version
from workbench.arrow_answers import (
    arrow_answer,
    arrow_bytes_answer,
    binary_columns,
    compute,
    constant,
    key_of,
    null_columns,
    take_matching,
    with_metadata,
)
from workbench.build_slots import in_turn
from workbench.exceptions import NotFoundError, UnprocessableError, ValidationError
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit import read_summary
from workbench.lancekit.answers import UNKEPT, AnswerKey, IfNoneMatch, answer_bytes, dataset_of, keyed_reads, not_modified, request_digest, tagged
from workbench.lancekit.capability_tables import FRAME_INDEX
from workbench.lancekit.cells import ROW_ID, as_it_is, joined_chars, read_found, read_rows, read_slice, shortened, shorter
from workbench.lancekit.descriptor import HIT_SEARCH, AtlasSpace, Declared, Search, place_of
from workbench.lancekit.document_fields import attach_document_fields, document_only_fields
from workbench.lancekit.introspect import TableAt, is_text_type
from workbench.lancekit.keys import item_filter
from workbench.lancekit.predicate import and_, eq, one_of, or_
from workbench.lancekit.read_at import AtParam, VersionAt
from workbench.lancekit.read_summary import answered, asked, cut, scan
from workbench.lancekit.registry import DatasetHandle, DescribedAnewError, table_dataset
from workbench.lancekit.row_filters import FiltersParam, RowFilter
from workbench.lancekit.scans import in_scan_slot
from workbench.lancekit.words import MAX_WORDS, MOST_FUZZY, words_query
from workbench.media.deps import DatasetParam, StateDep
from workbench.media.read_route import ReadRoute
from workbench.media.state import AppState, dataset_handle


logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/atlas", tags=["atlas"], route_class=ReadRoute)

#: Rows per caption-attach scan when decorating a selection with frame captions.
_FRAME_CAPTION_BATCH_SIZE = 500

#: How many points a space's sample holds: the plain-table atlas's bound, 20,000 points of 10,000,000 read in 38 ms on the
#: disk (measured 2026-12-07 on pylance 15.0.0, the scale reading's m10, the plan's eight columns and the row id).
SAMPLE_POINTS: int = ATLAS_POINTS

#: What a count of a column says where the scan slot's own time ends it.
_COUNTING, _AGAIN = "counting this column", "try again"

SpaceParam = Annotated[str | None, Query(description="Projection space to read (first declared when omitted).")]


def _space(handle: DatasetHandle, name: str | None) -> AtlasSpace:
    """The atlas ``name`` names, or the first the dataset has where none is named."""
    spaces, lost = handle.declared.atlas, handle.descriptor
    if not spaces:
        raise NotFoundError(lost.why_without("atlas.", "search.atlas_") or "no atlas spaces declared for dataset")
    if name is None:
        return spaces[0]
    if (space := next((s for s in spaces if s.name == name), None)) is not None:
        return space
    named = next((s for s in lost.whole.atlas if s.name == name), None) if lost.whole is not None else None
    # Why the items' own is not drawn is said at its x and y.
    own = lost.why_without("search.atlas_") if named is not None and lost.whole is not None and named is place_of(lost.whole) else None
    if (why := own or lost.left_out.get(f"atlas.{name}")) is not None:
        raise NotFoundError(why)
    raise ValidationError(f"unknown space ({'|'.join(s.name for s in spaces)})")


def _built(ds: lance.LanceDataset, space: AtlasSpace) -> bool:
    """Whether the space is built: its x column holds a value in any row. One row found is the answer, so no row past it
    is read (a scan with ``limit=1``); counting them read every row, and the atlas asks its points only once this is
    answered. Measured on pylance 15.0.0 and the scale reading's 10M: 16 to 35 ms counted, 4 to 6 ms found."""
    return scan(ds, columns=[], filter=f"`{space.x}` IS NOT NULL", limit=1, with_row_id=True).num_rows > 0


@router.get("/status", dependencies=[READS_DATASET])
def atlas_status(caller: CallerDep, state: StateDep, space: SpaceParam = None, dataset: DatasetParam = None, at: AtParam = None) -> AtlasStatusResponse:
    """Which projection spaces are built: ``spaces`` reports every declared space's (so the UI can gate its toggle), and
    ``projected`` the requested ``space``'s."""
    handle = dataset_handle(state, dataset, caller, at=at)
    declared = handle.declared
    requested = _space(handle, space)
    asked("whether each map is built")
    datasets = handle.datasets(s.table for s in declared.atlas)
    built = {s.name: _built(datasets[s.table], s) for s in declared.atlas}
    return AtlasStatusResponse(projected=built[requested.name], space=requested.name, spaces=built)


@router.get("/points", dependencies=[READS_DATASET])
def atlas_points_manifest(
    caller: CallerDep,
    state: StateDep,
    settings: SettingsDep,
    space: SpaceParam = None,
    dataset: DatasetParam = None,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """Find a space's points: the manifest, one Arrow row per chunk (`docs/design/data-path.md` §8.3), which the map
    fetches by id from ``/points/{chunk}`` as its view needs them.

    Each row names a chunk's ``id``, its ``fragment``, its row range (``start``, ``end``) and ``rows``, its ``group``,
    the ``bytes`` it is expected to take unpacked (:data:`lance_atlas.POINT_BYTES` a row) and, where the table keeps a zone map of
    the space's x and of its y, the box its points lie in as drawn (``min_x``, ``min_y``, ``max_x``, ``max_y``; null
    where it does not, and a chunk then says its box itself). The metadata carries the ``space``, the ``count`` of rows
    in all, and the most points a page reads ``whole`` and holds in ``detail`` past that (the viewer's settings).

    Planned from what the table's manifest records of each fragment and from its zone maps alone, so no row is read,
    and only after the caller's own open of the table: tagged by its version, 304 while it stands, with nothing counted
    first."""
    requested, ds, key, handle = _read_as_caller(state, caller, space, dataset, at, settings)
    asked(f"the points of the map “{requested.name}”")

    def build() -> bytes:
        with as_problems():
            manifest = _atlas(handle, requested, ds).manifest(whole=settings.atlas_whole_points, detail=settings.atlas_detail_points)
        answered(manifest.rows)
        return manifest.body

    return answer_bytes(state.answers, key, if_none_match, build)


@router.get("/sample", dependencies=[READS_DATASET])
def atlas_points_sample(
    caller: CallerDep,
    state: StateDep,
    settings: SettingsDep,
    version: VersionAt,
    space: SpaceParam = None,
    dataset: DatasetParam = None,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
    accept_encoding: AcceptEncoding = None,
) -> Response:
    """A sample of a space's points, drawn by a page before any chunk where the space is past what it reads whole: the
    rows at :data:`SAMPLE_POINTS` evenly spaced live positions in the table's scan order (every row where it holds no
    more), read through Lance's random read (``LanceDataset.take``, Sjöbod's `lance_docs/lance/guide/read_and_write.md` §
    Random read), the plain-table atlas's read and bound (`viewer.services.derived_views.ATLAS_POINTS`). Encoded as a
    chunk is, with each point's ``fragment`` and live-row ``offset`` beside it, so the page knows which chunk holds it;
    the metadata says the ``rows`` it was drawn from. Read at ``version``, the table version the manifest was planned at
    (its ``version`` metadata), so each point's fragment and offset name a chunk of that manifest whatever was committed
    between the two reads; a version gone is a 410 (`workbench.lancekit.read_at.VersionGoneError`), which the page answers
    with the status bar's Refresh."""
    requested, ds, key, handle = _read_as_caller(state, caller, space, dataset, at, settings, "sample", SAMPLE_POINTS, version)
    asked(f"points of the map “{requested.name}”, evenly spaced")

    def build() -> bytes:
        with as_problems():
            atlas = _atlas(handle, requested, at_version(ds, requested.table, version))
            if atlas.rows > SAMPLE_POINTS:
                cut("points of a sample", f"{SAMPLE_POINTS:,} of {atlas.rows:,}")
            sample = atlas.sample(SAMPLE_POINTS)
        answered(sample.rows)
        return packed(sample.body)

    answer = as_accepted(answer_bytes(state.answers, key, if_none_match, build), accept_encoding)
    # Read at the version the manifest was planned at, which the open above may have moved past.
    read_summary.opened(handle.qualified_table(requested.table), TableAt.parse(version).version)
    return answer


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
    at: AtParam = None,
    accept_encoding: AcceptEncoding = None,
) -> Response:
    """Fetch one chunk of a space's points by its id: one Arrow IPC stream (``x``/``y``, the identity keys,
    ``rowid``, the ``doc`` dictionary, the ``cluster`` codes and the channels, each dictionary the chunk's own; the doc
    labels in ``docFiles``). Sent ``private, max-age`` of a year and ``immutable``: the id fixes the bytes. Kept, and
    sent to a client that takes it, compressed (`viewer.services.atlas_reads.packed`).

    Read as the caller on every fetch, like any read: the dataset resolved and the table opened as them (a refusal
    is theirs, whatever id they name), and the id derived again from the fragment that open holds, so an id the table no
    longer holds (a delete or an update on its fragment, a compaction) is a 404 and the page finds again."""
    handle = dataset_handle(state, dataset, caller, at=at)
    requested = _space(handle, space)
    asked(f"points of the map “{requested.name}”, rows {start + 1} to {end} of fragment {fragment}")
    ds = handle.dataset(requested.table)
    ref = ChunkRef(id=chunk, fragment=fragment, start=start, end=end)

    def build() -> bytes:
        points = atlas.chunk(ref)
        answered(points.rows)
        return packed(points.body)

    with as_problems():
        atlas = _atlas(handle, requested, ds)
        # Asked whether or not the chunk is kept: what is kept is another open's.
        atlas.require_current(ref)
        # Kept by its id, which fixes its bytes, so no version is in its key.
        key = AnswerKey(dataset=dataset_of(handle), reads=(), request=request_digest("atlas-points-chunk", chunk))
        built = state.answers.get_or_build(key, build, lambda body: len(body) + 256)
    return as_accepted(arrow_bytes_answer(built, headers=LONG_LIVED), accept_encoding)


ColumnParam = Annotated[str, Query(min_length=1, max_length=1024, description="A column of the map's items the dataset's description shows.")]


@router.get("/distribution", dependencies=[READS_DATASET], response_model=Distribution)
async def atlas_distribution(
    request: Request,
    caller: CallerDep,
    state: StateDep,
    slots: ScanSlotsDep,
    column: ColumnParam,
    space: SpaceParam = None,
    dataset: DatasetParam = None,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """How the values of ``column`` are spread over the space's whole table (`lance_atlas.Distribution`): a number's over
    equal steps of its range, any other's by its most frequent values, with what a bound left out said.

    Read in the pod's scan slot in its turn, or answered 503 with Retry-After, and ended once nobody waits for it. Kept until the table
    changes, but for one its time bound cut. 400 for a column the description does not show of the map's items, whether or
    not the table holds it, and for one whose values are neither numbers nor names."""
    atlas, key = await run_in_threadpool(_shown_column, state, caller, space, dataset, at, column)
    asked(f"how “{column}” is spread")
    if (unchanged := not_modified(key, if_none_match)) is not None:
        return unchanged

    def build(stop: threading.Event) -> Distribution:
        return in_scan_slot(slots, stop, lambda check: counted(atlas, column, check), doing=_COUNTING, helps=_AGAIN)

    def size(found: Distribution) -> int:
        # One time cut is not kept: asked again, it may be reached.
        return sys.maxsize if "seconds" in found.cut else len(found.model_dump_json())

    whole = await in_turn(lambda: state.answers.get_or_build_async(key, build, size, gone=request.is_disconnected), request.is_disconnected)
    return tagged(whole.model_dump_json().encode(), None if "seconds" in whole.cut else key, media_type="application/json")


@router.post("/distribution", dependencies=[READS_DATASET])
async def atlas_selection_distribution(
    request: Request,
    response: Response,
    caller: CallerDep,
    state: StateDep,
    slots: ScanSlotsDep,
    body: SelectedPoints,
    column: ColumnParam,
    space: SpaceParam = None,
    dataset: DatasetParam = None,
    at: AtParam = None,
) -> Distribution:
    """``column`` over the selected points, counted in the steps or categories of ``like``: the answer ``GET`` gave of the
    whole, which the page draws them beside and hands back, so no whole is read for a selection, nor counted in other steps
    than the page's where a time bound cut it.

    The points are named as ``POST /chunks`` takes them, by the ``rowid`` each was sent with, at the version ``at`` names: one
    the table does not hold there matches no row and is counted ``gone``. At most as many as a distribution reads
    (``lance_atlas.SELECTED_ROWS``), else 422: of a larger selection the page sends that many, evenly spaced, and how many
    there are (``of``). Kept nowhere."""
    selected = len(body.rowids) if body.of is None else body.of
    response.headers.update(UNKEPT)
    atlas, key = await run_in_threadpool(_shown_column, state, caller, space, dataset, at, column)
    asked(f"how “{column}” is spread over {selected:,} selected point{'' if selected == 1 else 's'}")

    def build(stop: threading.Event) -> Distribution:
        return in_scan_slot(
            slots, stop, lambda check: counted(atlas, column, check, rowids=body.rowids, of=body.of, like=body.like), doing=_COUNTING, helps=_AGAIN
        )

    # Of this request alone, built through the answers for the stop they set once its caller has left.
    mine = key.model_copy(update={"request": uuid.uuid4().hex})
    return await in_turn(
        lambda: state.answers.get_or_build_async(mine, build, lambda _found: sys.maxsize, gone=request.is_disconnected), request.is_disconnected
    )


@router.get("/matches", dependencies=[READS_DATASET])
async def atlas_matches(
    request: Request,
    caller: CallerDep,
    state: StateDep,
    slots: ScanSlotsDep,
    filters: FiltersParam = None,
    q: Annotated[str, Query(max_length=MAX_WORDS, description="The words a match holds, as a search by keyword finds them.")] = "",
    phrase: Annotated[bool, Query(description="The words as one phrase.")] = False,
    fuzziness: Annotated[int, Query(ge=0, le=MOST_FUZZY, description="How many misspelt letters a word is found by.")] = 0,
    table: Annotated[str | None, Query(max_length=256, description="The declared search whose items match; its default when none.")] = None,
    space: SpaceParam = None,
    dataset: DatasetParam = None,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """Every point of the space whose item meets every ``filter`` and holds the words ``q``, not the best of them: the set
    of their row ids as one Arrow IPC stream (`viewer.services.matches`), with how many ``matched`` of how many rows in all
    (``total``) in the metadata. Where the space is drawn from a table that is not the items' own, a point matches where an
    item of its key does.

    Read in the pod's scan slot in its turn, or answered 503 with Retry-After, ended once nobody waits, tagged by the tables read and
    kept. 422 for a filter the items' table cannot answer, or where nothing is asked; 400 for one past its bounds."""
    wanted, words = RowFilter.parse(filters), q.strip()
    if not wanted and not words:
        raise UnprocessableError("a match needs words or a filter")
    asked(f"every match on the map{f' “{space}”' if space else ''}", f"“{words}” by keyword" if words else None, *(one.words for one in wanted))

    def _open() -> tuple[AnswerKey, Callable[[threading.Event], bytes]]:
        handle = dataset_handle(state, dataset, caller, at=at)
        requested, search = _space(handle, space), handle.declared.search_named(table)
        if search is None:
            raise NotFoundError(f"dataset {handle.id!r} declares no items to match")
        if words and search.fts is None:
            raise ValidationError("keyword search is not configured for this dataset")
        opened, key = keyed_reads(
            handle,
            [requested.table, search.row_table],
            "atlas-matches",
            requested.name,
            search.name,
            words,
            phrase,
            fuzziness,
            *(one.model_dump_json() for one in wanted),
        )
        items, points, info = opened[search.row_table], opened[requested.table], handle.descriptor.tables[search.row_table]
        query = words_query(words, info, search.fts.column, phrase=phrase, fuzziness=fuzziness) if words and search.fts is not None else None
        fields = [name for name in handle.declared.identity.item_fields if name in items.schema.names and name in points.schema.names]

        def build(stop: threading.Event) -> bytes:
            among = None if requested.table == search.row_table else (points, fields)
            return match_body(every_match(items, info, wanted, query, slots, stop, among=among), total=points.count_rows())

        return key, build

    key, build = await run_in_threadpool(_open)
    if (unchanged := not_modified(key, if_none_match)) is not None:
        return unchanged
    return tagged(await in_turn(lambda: state.answers.get_or_build_async(key, build, len, gone=request.is_disconnected), request.is_disconnected), key)


def _shown_column(
    state: AppState, caller: LakehouseCaller, space: str | None, dataset: str | None, at: list[str] | None, column: str
) -> tuple[Atlas, AnswerKey]:
    """The space over the caller's own open of its table, and the key of how ``column`` is spread over the whole of it.

    Raises:
        ValidationError: The dataset's description shows no such column of the space's items; it tells no table's other ones."""
    handle = dataset_handle(state, dataset, caller, at=at)
    requested = _space(handle, space)
    opened, key = keyed_reads(handle, [requested.table], "atlas-distribution", requested.name, column)
    ds = opened[requested.table]
    with as_problems():
        atlas = _atlas(handle, requested, ds)
    present = set(ds.schema.names)
    channels = (channel.source(present) for channel in requested.channels)
    if column not in {*hit_columns(handle.declared, present), *channels, requested.x, requested.y, requested.cluster} & present:
        raise ValidationError(f"the dataset's description shows no column {column!r} of the items of the map {requested.name!r}")
    return atlas, key


def _atlas(handle: DatasetHandle, space: AtlasSpace, ds: lance.LanceDataset) -> Atlas:
    """``space`` over ``ds``, the caller's own open of its table."""
    return Atlas(ds, described_space(handle.declared, space, ds.schema), identity=table_identity(handle, space.table, ds), reads=READS)


def _read_as_caller(
    state: AppState, caller: LakehouseCaller, space: str | None, dataset: str | None, at: list[str] | None, settings: ViewerSettings, *request: object
) -> tuple[AtlasSpace, lance.LanceDataset, AnswerKey, DatasetHandle]:
    """The caller's own open of the space's table, resolved and opened as them, or their refusal, and the key of what it
    answers: nothing is read past the table's manifest."""
    handle = dataset_handle(state, dataset, caller, at=at)
    requested = _space(handle, space)
    opened, key = keyed_reads(
        handle,
        [requested.table],
        "atlas-manifest",
        requested.name,
        chunks.CHUNK_REVISION,
        chunks.CHUNK_ROWS,
        POINT_BYTES,
        settings.atlas_whole_points,
        settings.atlas_detail_points,
        *request,
    )
    return requested, opened[requested.table], key, handle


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
        *declared.identity.item_fields,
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
    filter: str | None = None,
    rowids: Sequence[int] | None = None,
    text_max: int | None = None,
    limit: int | None = None,
    offset: int | None = None,
) -> pa.Table:
    """The hit doors' one read of corpus rows, as the Arrow Lance gives them (`finalize_hits` then completes them).

    They are read a few at a time (`workbench.lancekit.cells`), each text cell cut to ``text_max`` characters where one is given
    and else as `cells.shortened` says, and a binary cell is never read: its column is answered as nulls of its own type and
    named under ``binary`` in the metadata (a listing cannot show bytes, and the item's own door reads the row in full)."""
    schema = ds.schema
    binary = [c for c in binary_columns(schema) if c in columns]
    read = {name: as_it_is(name) for name in columns if name not in binary}
    short = shortened() if text_max is None else shortened(text_max, whole=False)
    if rowids is not None:
        table = read_rows(ds, read, short, pa.array(rowids, pa.uint64()))
    elif filter is not None:
        table = read_found(ds, read, short, filter=filter)
    else:
        table = read_slice(ds, read, short, limit=limit or 0, offset=offset)
    table = table.drop_columns([ROW_ID])
    for name in binary:
        table = table.append_column(schema.field(name), pa.nulls(table.num_rows, schema.field(name).type))
    metadata: dict[str, object] = {}
    if binary:
        metadata["binary"] = binary
    if text_max is not None:
        metadata["cut_at"] = str(text_max)
    return with_metadata(table, **metadata) if metadata else table


def finalize_hits(handle: DatasetHandle, rows: pa.Table, search: Search) -> pa.Table:
    """The hit doors' one completion of the rows of ``search``'s table, as Arrow operations over the table read: the search
    named on each as the search service names it (:data:`HIT_SEARCH`), the alignments column answered as ``alignments`` (its own type; the browser parses a row's when it opens it), the titles and details only
    the document table holds joined on, and the frame captions attached, each with its table's own type. What is joined
    on is listed as the row table's own cells are (:func:`_listed`)."""
    declared = handle.declared
    align = alignments_binding(declared)
    if align is not None and align[1] in rows.column_names and align[1] != "alignments":
        # `rename_columns` drops the schema's metadata, which says what the read cut and left unread.
        renamed = rows.rename_columns(["alignments" if name == align[1] else name for name in rows.column_names])
        rows = renamed.replace_schema_metadata(rows.schema.metadata)
    rows = _attach_document_fields(handle, constant(rows, HIT_SEARCH, search.name), search)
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
            if is_text_type(field.type):
                rows = rows.set_column(index, field, shorter(rows.column(index), int(cut)))
    return with_metadata(rows, binary=[*binary, *joined]) if joined else rows


def _attach_document_fields(handle: DatasetHandle, rows: pa.Table, search: Search) -> pa.Table:
    """Join onto each row the titles and details only its document's table holds (`workbench.lancekit.document_fields`),
    so an item is called by its document's title where only that table names it. A failed read leaves them out and is
    logged, as the captions are."""
    declared = handle.declared
    binding = declared.document
    if binding is None or rows.num_rows == 0:
        return rows
    fields = document_only_fields(declared, handle.descriptor.tables, search.row_table)
    if not fields:
        return rows
    try:
        documents = table_dataset(handle, binding.table)
        # A binary detail is never read (Lance reads such a cell only whole): it is joined on as nulls (`_listed`).
        binary = [name for name in binary_columns(documents.schema) if name in fields]
        rows = attach_document_fields(documents, declared.identity.doc_key, [f for f in fields if f not in binary], rows)
    except DescribedAnewError:
        raise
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
        by = identity.doc_key if identity.doc_key in ds.schema.names else key_fields[0]
        docs = compute("unique", rows.column(by).drop_null()).to_pylist()
        read: list[pa.Table] = []
        wide, short = {name: as_it_is(name) for name in (*key_fields, column)}, shortened(joined_chars(rows.num_rows, 1), each="each caption")
        for start in range(0, len(docs), _FRAME_CAPTION_BATCH_SIZE):
            # One `doc IN (...)` read over the matched documents' frame-0 rows, not a per-hit OR-of-ANDs: membership is
            # a hash lookup (~2.4x faster, measured); the exact chunks are then matched by their whole key.
            wanted = and_(one_of(ds.schema.field(by), docs[start : start + _FRAME_CAPTION_BATCH_SIZE]), eq(FRAME_INDEX, 0))
            read.append(read_found(ds, wide, short, found_by=[by], filter=wanted))
        frames = pa.concat_tables(read) if read else read_slice(ds, wide, short, limit=0)
        captions = take_matching(rows, key_of(rows, key_fields), frames, key_of(frames, key_fields)).column(column)
    except DescribedAnewError:
        raise
    except Exception:
        logger.warning("frame caption attach failed", exc_info=True)
        return rows
    field = pa.field(caption_key, captions.type)
    index = rows.schema.get_field_index(caption_key)
    return rows.set_column(index, field, captions) if index >= 0 else rows.append_column(field, captions)


def _listing(handle: DatasetHandle, qualified: str) -> Search:
    """The search that lists the rows of the table ``qualified`` names, where one of the dataset's does; else a 404 saying why none does."""

    def named(described: Declared | None) -> Search | None:
        searches = described.searches if described is not None else []
        return next((s for s in searches if handle.qualified_table(s.row_table) == qualified), None)

    if (search := named(handle.declared)) is not None:
        return search
    lost = handle.descriptor.why_without("search.other") if named(handle.descriptor.whole) is not None else None
    raise NotFoundError(lost or f"dataset {handle.id!r} does not list its items by the table {qualified!r}")


@router.post("/chunks/by-key", dependencies=[READS_DATASET])
def atlas_chunks_by_key(caller: CallerDep, state: StateDep, body: ChunkKeys, dataset: DatasetParam = None, at: AtParam = None) -> Response:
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

    Rows are returned UNORDERED and possibly SHORT: a key whose row was deleted, or which no row of this dataset can have
    (it was sent before the dataset was described anew), simply does not come back. The caller re-associates by key and
    must treat a missing row as "no corpus columns for this task" rather than an error — a task can legitimately outlive
    the row it points at, and #37 already made that a first-class state.

    ``table`` is the table the items record they were read from, since a key may name a row in each of two; 404 for one the
    dataset does not list its items by, never another table's rows.

    The answer is one Arrow IPC stream whose metadata carries ``key_fields`` beside the rows: the columns a key's values
    are of, in its order. Re-associating requires reading each row's own key back out of it (order cannot be trusted),
    which means knowing WHICH columns form the key — and a caller holding a task has no reason to have fetched the
    descriptor.
    """
    handle = dataset_handle(state, dataset, caller, at=at)
    declared = handle.declared
    if declared.search is None:
        raise NotFoundError("no row table declared for dataset")
    search = declared.search if body.table is None else _listing(handle, body.table)
    wanted = body.keys[:1000]
    asked(f"{len(wanted):,} row{'' if len(wanted) == 1 else 's'} by key")
    if len(body.keys) > len(wanted):
        cut("rows one selection reads", "1,000")
    ds = table_dataset(handle, search.row_table)
    columns = hit_columns(declared, set(ds.schema.names))
    named: list[str] = []
    for item in wanted:
        with suppress(UnprocessableError, ValidationError):
            named.append(item_filter(declared, ds.schema, [item.doc_id, *item.keys]))
    rows = read_hits(handle, ds, columns, filter=or_(*named)) if named else read_hits(handle, ds, columns, limit=0)
    return arrow_answer(with_metadata(finalize_hits(handle, rows, search), key_fields=declared.identity.item_fields), headers=UNKEPT)


@router.post("/chunks", dependencies=[READS_DATASET])
def atlas_chunks(caller: CallerDep, state: StateDep, body: ChunkRowIds, dataset: DatasetParam = None, at: AtParam = None) -> Response:
    """Full hits for a lasso/box/legend selection, addressed by ``_rowid``: one Arrow IPC stream of the rows as read, with
    the row table's own types, kept nowhere (a POST, untagged: `workbench.lancekit.answers.UNKEPT`).

    A flat ``_rowid IN (...)`` predicate lets Lance fetch exactly the selected
    rows by address (~one random-access take, not a filtered full scan), so a
    1000-point selection resolves in a few ms instead of seconds. Addresses are
    stable for the served table version; stale ids simply don't match. Capped at
    1000 (the table render budget); the full selection still drives map dimming.

    The rows come in the order their ids are asked in, an id asked twice once, at its first place.
    """
    handle = dataset_handle(state, dataset, caller, at=at)
    declared = handle.declared
    if declared.search is None:
        raise NotFoundError("no row table declared for dataset")
    distinct = list(dict.fromkeys(body.rowids))
    rowids = distinct[:1000]
    asked(f"{len(rowids):,} row{'' if len(rowids) == 1 else 's'} of a selection")
    if len(distinct) > len(rowids):
        cut("rows one selection reads", "1,000")
    ds = table_dataset(handle, declared.search.row_table)
    columns = hit_columns(declared, set(ds.schema.names))
    if not rowids:
        return arrow_answer(finalize_hits(handle, read_hits(handle, ds, columns, limit=0), declared.search), headers=UNKEPT)
    return arrow_answer(finalize_hits(handle, read_hits(handle, ds, columns, rowids=rowids), declared.search), headers=UNKEPT)
