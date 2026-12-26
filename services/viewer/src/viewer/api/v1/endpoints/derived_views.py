"""The doors a person's set-up of a table nobody stamped reads through (`viewer.services.derived_views`).

Under ``/api/datasets/{id}/tables/{table}/``: ``profile`` is what a sample says of each column, which the set-up forms
suggest from; ``atlas`` the points the picked columns place (one Arrow IPC stream, as the stamped atlas's); ``graph``
the nodes and edges they link and ``tree`` the hierarchy they nest, each with what the read saw and cut;
``graph/check`` and ``tree/check`` what the picked columns hold in the profile's sample alone, which the form shows
before anything is drawn; and ``graph/rows`` and ``tree/rows`` the rows one node stands for, decided by the same code
that counted them. ``/api/datasets/{id}/documents/peaks`` is a stamped dataset's document's waveform, and
``.../spectrogram`` its spectrogram's plan and ``.../spectrogram/{level}/{tile}`` its tiles, each decoded from its media
blob by `derive` (`viewer.services.waveform`, `viewer.services.spectrogram`, ADR 0043) and kept the same way.

Each is a read of the table as the caller, behind the same gate as the plain rows (`READS_DATASET`: a verified person
who may read the source; a lakehouse decides on the person's own token), at the version named or the latest. The table
is opened as the caller first, so a kept answer is reached only behind the caller's own read. An answer is kept per
(table read, read, the columns picked) in the pod's answers (`workbench.lancekit.answers`), within the one budget every
kept answer shares, built once however many ask for it cold, and tagged by that key: the same request after no commit is
answered 304. A cold build of a whole view
takes one of the viewer's derived build slots (`workbench.build_slots`; ``VIEWER_DERIVED_BUILDS``) or is refused
with 503 and Retry-After; a build every caller has left stops at its next check and keeps nothing.
"""

from __future__ import annotations

import contextlib
import math
from collections.abc import Callable
from typing import Annotated

import lance
import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
from fastapi import APIRouter, Path, Query, Request, Response
from pydantic import BaseModel, ConfigDict
from starlette.concurrency import run_in_threadpool

from viewer.api.dependencies import DocKeyParam, derive_slots, derived_slots
from viewer.api.security import READS_DATASET, CallerDep, CurrentSubject, SettingsDep
from viewer.api.v1.endpoints.datasets import TableParam, table_at
from viewer.api.v1.endpoints.signed_media import media_links
from viewer.core.config import ViewerSettings
from viewer.services import signed_media
from viewer.services.derived_views import (
    DEADLINE_SECONDS,
    PROFILE_ROWS,
    Abandoned,
    AtlasSpec,
    Budget,
    DerivedTree,
    GraphGrowth,
    GraphNodeQuery,
    GraphPathQuery,
    GraphSpec,
    Picks,
    ReadExtent,
    TreeNodeQuery,
    TreeSpec,
    budget,
    build_atlas,
    build_graph,
    build_tree,
    graph_between,
    graph_body,
    graph_kept,
    graph_members,
    graph_on,
    graph_unkept,
    grow_graph,
    grown_body,
    name_graph,
    name_tree,
    profile_table,
    strict_json,
    tree_json,
    tree_members,
)
from viewer.services.graph_paths import STEPS, Paths, PathsStoppedError, paths_table, shortest_paths
from viewer.services.plain_rows import ColumnView, columns_of, page_of_rowids
from viewer.services.signed_media import SignedBlob
from viewer.services.spectrogram import coarse_tile, finer_tile, kept_coarse, plan_table
from viewer.services.waveform import Derive, StoppedWaiting, UnreadableMedia, peaks_table
from workbench.arrow_answers import arrow_answer, arrow_body
from workbench.arrow_ipc import decode_arrow_body
from workbench.build_slots import BuildSlots
from workbench.derived_media import DERIVE_LINK_SECONDS, MAX_SPECTRUM_LEVELS, MAX_TILE, TILE_COLUMNS, level_columns
from workbench.exceptions import NotFoundError, ServiceUnavailableError, UnprocessableError
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.answers import AnswerKey, TableRead, dataset_of, declared_digest, not_modified, request_digest, tagged
from workbench.lancekit.blob_reads import open_cell
from workbench.lancekit.blobs import is_blob_field
from workbench.lancekit.introspect import TableAt, TableInfo
from workbench.lancekit.keys import key_is, validate_doc_key
from workbench.lancekit.read_at import AtParam, VersionAt
from workbench.lancekit.read_summary import asked, scan
from workbench.lancekit.registry import PinnedHandle
from workbench.media.deps import StateDep
from workbench.media.read_route import ReadRoute
from workbench.media.state import AppState, dataset_handle
from workbench.sources import NamespaceSource, SjobodSource, TablesSource


router = APIRouter(prefix="/api/datasets", tags=["datasets"], route_class=ReadRoute)

#: What a JSON answer carries where it is kept nowhere.
_UNTAGGED = {"Cache-Control": "private, no-cache"}

type Build = Callable[[lance.LanceDataset, list[ColumnView], Budget], bytes]


class _Opened(BaseModel):
    """The table a request reads, opened as its caller, and what it was read as."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    ds: lance.LanceDataset
    info: TableInfo
    columns: list[ColumnView]
    qualified: str
    dataset: str
    read: TableRead
    #: The dataset as a key names it (`workbench.lancekit.answers.dataset_of`).
    named: str
    declared: str


async def _open(state: AppState, caller: LakehouseCaller, dataset_id: str, table: str, version: str | None) -> _Opened:
    def opened() -> _Opened:
        handle = dataset_handle(state, dataset_id, caller)
        ds, info = table_at(handle, table, version)
        qualified = handle.qualified_table(table)
        return _Opened(
            ds=ds,
            info=info,
            columns=columns_of(ds.schema, info),
            qualified=qualified,
            dataset=handle.id,
            read=TableRead.of(qualified, ds),
            named=dataset_of(handle),
            declared=declared_digest(handle),
        )

    return await run_in_threadpool(opened)


def _key(table: _Opened, read: str, picks: str) -> AnswerKey:
    """The key of ``read``'s answer over the table as the request read it, for ``picks``."""
    return AnswerKey(dataset=table.named, reads=(table.read,), request=request_digest(table.declared, read, picks))


def _unchanged(request: Request, key: AnswerKey) -> Response | None:
    return not_modified(key, request.headers.get("if-none-match"))


async def _answer(
    request: Request,
    state: AppState,
    table: _Opened,
    read: str,
    picks: str,
    build: Build,
    *,
    slots: BuildSlots | None,
) -> bytes:
    """``build``'s answer for the opened table, kept in the pod's answers and built once (`workbench.lancekit.answers`);
    a cold build takes one of ``slots`` first (a derived view's, or a read of `derive`'s answer), and a build every
    caller has left stops at its next check and keeps nothing.

    Raises:
        BuildsBusy: The build is cold and every one of its slots is taken (503 with Retry-After).
    """
    try:
        return await state.answers.get_or_build_async(
            _key(table, read, picks),
            lambda stop: build(table.ds, table.columns, budget(stop)),
            len,
            gone=request.is_disconnected,
            start=(lambda: slots.acquire().release) if slots is not None else None,
        )
    except Abandoned as exc:
        raise ServiceUnavailableError("this view was being drawn for a caller who left; ask again", headers={"Retry-After": "1"}) from exc


def _json(body: bytes, key: AnswerKey) -> Response:
    return tagged(body, key, media_type="application/json")


def _members(rowids: pa.Array | list[int], extent: ReadExtent) -> bytes:
    """A node's rows as kept: the read's extent as one line of JSON, then the row ids as uint64."""
    return extent.model_dump_json().encode() + b"\n" + np.asarray(rowids, dtype=np.uint64).tobytes()


def _unmembers(body: bytes) -> tuple[pa.Array, ReadExtent]:
    head, _, rest = body.partition(b"\n")
    return pa.array(np.frombuffer(rest, dtype=np.uint64)), ReadExtent.model_validate_json(head)


def _picks_in_words(spec: BaseModel) -> str:
    """The columns a set-up picked, each by its role: ``x from longitude, y from latitude``."""
    roles = spec.model_dump(mode="json", exclude={"version", "shape", "separator"}, exclude_defaults=True)
    return ", ".join(f"{role} from {column}" for role, column in roles.items())


def _name(key: str) -> str:
    """The value a graph node's typed key holds (``s:Uppsala``)."""
    return key.partition(":")[2]


async def _page(opened: _Opened, body: bytes, offset: int, limit: int, key: AnswerKey) -> Response:
    """One page of a node's rows: one Arrow IPC stream as the plain rows' (`plain_rows.page_of_rowids`), the read they
    were decided over as the page's ``extent``, tagged by ``key``."""
    rowids, extent = _unmembers(body)
    page = await run_in_threadpool(page_of_rowids, opened.ds, opened.info, opened.qualified, rowids, offset, limit, extent=extent.model_dump(mode="json"))
    return arrow_answer(page, headers=key.headers)


@router.get("/{dataset_id}/tables/{table}/profile", dependencies=[READS_DATASET])
async def table_profile(request: Request, caller: CallerDep, state: StateDep, dataset_id: str, table: TableParam, picks: Annotated[Picks, Query()]) -> Response:
    """What a sample of the table says of each column (its kind, distinct values, nulls, a path's separator, the key
    columns its values are found among, whether a vector can be projected), for the set-up forms to suggest from.
    Answers ``TableProfile``."""
    asked(f"what a sample of {PROFILE_ROWS:,} rows holds")
    opened = await _open(state, caller, dataset_id, table, picks.version)
    if (unchanged := _unchanged(request, key := _key(opened, "profile", ""))) is not None:
        return unchanged

    def build(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        return strict_json(profile_table(ds, columns, table, within=within))

    return _json(await _answer(request, state, opened, "profile", "", build, slots=None), key)


@router.get("/{dataset_id}/tables/{table}/atlas", dependencies=[READS_DATASET])
async def table_atlas(
    request: Request, caller: CallerDep, state: StateDep, settings: SettingsDep, dataset_id: str, table: TableParam, spec: Annotated[AtlasSpec, Query()]
) -> Response:
    """The points the picked columns place, as one Arrow IPC stream: float16 ``x``/``y`` in ``[-1, 1]``, each point's
    ``rowid``, and a ``color`` and a ``label`` where picked; a vector column is projected to two dimensions. The
    schema's metadata says how much of the table was read, sampled and left out. 400 for a pick the table cannot
    answer, 503 with Retry-After while every build slot is taken."""
    asked("a map", _picks_in_words(spec))
    opened = await _open(state, caller, dataset_id, table, spec.version)
    if (unchanged := _unchanged(request, key := _key(opened, "atlas", spec.cache_key()))) is not None:
        return unchanged

    def build(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        return build_atlas(ds, columns, spec, within=within)

    return tagged(await _answer(request, state, opened, "atlas", spec.cache_key(), build, slots=await derived_slots(state, settings)), key)


@router.get("/{dataset_id}/tables/{table}/graph", dependencies=[READS_DATASET])
async def table_graph(
    request: Request, caller: CallerDep, state: StateDep, settings: SettingsDep, dataset_id: str, table: TableParam, spec: Annotated[GraphSpec, Query()]
) -> Response:
    """The nodes and edges the picked columns link (an edge table's from and to, or a self-referencing table's id and
    points-to), the heaviest kept, each node with its typed key and the rows naming it, and what the rows read say of
    them. The links are built once for every label and colour, which are read for the nodes drawn alone. Answers two
    Arrow parts, ``nodes`` and ``edges`` (`derived_views.graph_body`); 400 for a pick the table cannot answer, 503 with
    Retry-After while every slot is taken."""
    asked("a graph", _picks_in_words(spec))
    opened = await _open(state, caller, dataset_id, table, spec.version)
    if (unchanged := _unchanged(request, key := _key(opened, "graph-arrow", spec.cache_key()))) is not None:
        return unchanged

    def structure(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        return graph_kept(build_graph(ds, columns, spec, within=within))

    graph = graph_unkept(await _answer(request, state, opened, "graph-structure", spec.structure_key(), structure, slots=await derived_slots(state, settings)))

    def named(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        within.check()
        return graph_body(name_graph(ds, columns, spec, graph))

    return tagged(await _answer(request, state, opened, "graph-arrow", spec.cache_key(), named, slots=None), key)


@router.get("/{dataset_id}/tables/{table}/graph/check", dependencies=[READS_DATASET])
async def table_graph_check(
    request: Request, caller: CallerDep, state: StateDep, dataset_id: str, table: TableParam, spec: Annotated[GraphSpec, Query()]
) -> Response:
    """What the picked columns hold in the profile's sample alone (``PROFILE_ROWS`` rows): the graph's diagnostics, which
    the set-up form shows before anything is drawn. Answers ``GraphDiagnostics``."""
    asked("a graph tried on a sample", _picks_in_words(spec))
    opened = await _open(state, caller, dataset_id, table, spec.version)
    if (unchanged := _unchanged(request, key := _key(opened, "graph-check", spec.structure_key()))) is not None:
        return unchanged

    def check(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        return strict_json(build_graph(ds, columns, spec, within=within, cap=PROFILE_ROWS).diagnostics)

    return _json(await _answer(request, state, opened, "graph-check", spec.structure_key(), check, slots=None), key)


@router.post("/{dataset_id}/tables/{table}/graph/neighbours", dependencies=[READS_DATASET])
async def table_graph_neighbours(
    request: Request,
    caller: CallerDep,
    state: StateDep,
    settings: SettingsDep,
    dataset_id: str,
    table: TableParam,
    growth: GraphGrowth,
    version: Annotated[VersionAt | None, Query()] = None,
) -> Response:
    """The neighbours of one of the graph's nodes that are not drawn yet (`derived_views.grow_graph`), for a graph grown in
    place: two Arrow parts as the graph's, ``more`` (how many further neighbours it has) and the read's ``extent`` on the
    first. Read again from the table, in one of the build slots, and stopped when the caller leaves."""
    asked(f"the neighbours of the node {_name(growth.key)}, the {growth.limit:,} heaviest not drawn yet", _picks_in_words(growth.spec()))
    opened = await _open(state, caller, dataset_id, table, version)

    def grown(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        found, more = grow_graph(ds, columns, growth.spec(), growth, within=within)
        return grown_body(found, more=more)

    picks = f"{growth.spec().cache_key()}\x00{growth.model_dump_json(include={'key', 'shown', 'limit'})}"
    return tagged(await _answer(request, state, opened, "graph-neighbours", picks, grown, slots=await derived_slots(state, settings)), None)


@router.get("/{dataset_id}/tables/{table}/graph/paths", dependencies=[READS_DATASET])
async def table_graph_paths(
    request: Request, caller: CallerDep, state: StateDep, settings: SettingsDep, dataset_id: str, table: TableParam, query: Annotated[GraphPathQuery, Query()]
) -> Response:
    """The shortest paths between two of the graph's nodes, its edges walked either way (`viewer.services.graph_paths`), in
    the read the graph was drawn from: the knowledge graph's paths' three Arrow parts (`viewer.api.v1.endpoints.graph`)."""
    if query.start == query.end:
        raise UnprocessableError("a path is between two nodes; start and end name the same one")
    asked(f"the shortest paths from {_name(query.start)} to {_name(query.end)}, at most {STEPS} steps", _picks_in_words(query.spec()))
    opened = await _open(state, caller, dataset_id, table, query.version)
    spec = query.spec()
    picks = f"{spec.cache_key()}\x00{query.start}\x00{query.end}"
    if (unchanged := _unchanged(request, key := _key(opened, "graph-paths", picks))) is not None:
        return unchanged

    def searched(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        joined, keys, source, target = graph_between(ds, columns, spec, within=within)
        ends = [pc.index(keys, end).as_py() for end in (query.start, query.end)]
        # A node whose rows all lack an end is in no edge, so no path reaches it.
        found = Paths() if min(ends) < 0 else shortest_paths(source, target, len(keys), ends[0], ends[1], within)
        on = keys.take(pa.array(sorted({n for route in found.routes for n in route}), pa.int64()))
        part_of = graph_on(ds, columns, spec, joined, on)
        paths = paths_table(found, lambda numbers: keys.take(pa.array(numbers, pa.int64())))
        return grown_body(part_of, paths, steps=found.steps, total=found.total, most_steps=STEPS)

    try:
        body = await _answer(request, state, opened, "graph-paths", picks, searched, slots=await derived_slots(state, settings))
    except PathsStoppedError as exc:
        raise ServiceUnavailableError(f"the search for paths stopped at its deadline of {DEADLINE_SECONDS:g} s") from exc
    return tagged(body, key)


@router.get("/{dataset_id}/tables/{table}/graph/rows", dependencies=[READS_DATASET])
async def table_graph_rows(
    request: Request, caller: CallerDep, state: StateDep, settings: SettingsDep, dataset_id: str, table: TableParam, query: Annotated[GraphNodeQuery, Query()]
) -> Response:
    """One page of the rows that name the graph's node ``key``, or any of several (as its from or to, or its id or points-to), in the read
    the graph was drawn from: the rows a node's count counted, as the plain rows' Arrow answer."""
    named = f"the node {_name(query.key[0])}" if len(query.key) == 1 else f"any of {len(query.key):,} nodes"
    asked(f"rows naming {named}", f"rows {query.offset + 1:,} to {query.offset + query.limit:,}")
    opened = await _open(state, caller, dataset_id, table, query.version)
    spec = GraphSpec.model_validate(query.model_dump(exclude={"key", "offset", "limit"}))
    keys = "\x00".join(sorted(set(query.key)))
    page_key = _key(opened, "graph-rows-page", f"{spec.structure_key()}\x00{keys}\x00{query.offset}\x00{query.limit}")
    if (unchanged := _unchanged(request, page_key)) is not None:
        return unchanged

    def members(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        return _members(*graph_members(ds, columns, spec, query.key, within=within))

    body = await _answer(request, state, opened, "graph-rows", f"{spec.structure_key()}\x00{keys}", members, slots=await derived_slots(state, settings))
    return await _page(opened, body, query.offset, query.limit, page_key)


@router.get("/{dataset_id}/tables/{table}/tree", dependencies=[READS_DATASET])
async def table_tree(
    request: Request, caller: CallerDep, state: StateDep, settings: SettingsDep, dataset_id: str, table: TableParam, spec: Annotated[TreeSpec, Query()]
) -> Response:
    """The hierarchy the picked columns nest (an id and a parent, or one path), its largest branches kept, each node with
    its key and the rows at or below it, with its orphans, cycles and cuts counted. Answers ``DerivedTree``; 400 for a
    pick the table cannot answer, 503 with Retry-After while every slot is taken."""
    asked("a tree", _picks_in_words(spec))
    opened = await _open(state, caller, dataset_id, table, spec.version)
    if (unchanged := _unchanged(request, key := _key(opened, "tree-named", spec.cache_key()))) is not None:
        return unchanged

    def structure(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        return tree_json(build_tree(ds, columns, spec, within=within))

    tree = DerivedTree.model_validate_json(
        await _answer(request, state, opened, "tree", spec.structure_key(), structure, slots=await derived_slots(state, settings))
    )

    def named(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        within.check()
        return tree_json(name_tree(ds, columns, spec, tree))

    return _json(await _answer(request, state, opened, "tree-named", spec.cache_key(), named, slots=None), key)


@router.get("/{dataset_id}/tables/{table}/tree/check", dependencies=[READS_DATASET])
async def table_tree_check(
    request: Request, caller: CallerDep, state: StateDep, dataset_id: str, table: TableParam, spec: Annotated[TreeSpec, Query()]
) -> Response:
    """What the picked columns hold in the profile's sample alone (``PROFILE_ROWS`` rows): the tree's diagnostics, which
    the set-up form shows before anything is drawn. Answers ``TreeDiagnostics``."""
    asked("a tree tried on a sample", _picks_in_words(spec))
    opened = await _open(state, caller, dataset_id, table, spec.version)
    if (unchanged := _unchanged(request, key := _key(opened, "tree-check", spec.structure_key()))) is not None:
        return unchanged

    def check(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        return strict_json(build_tree(ds, columns, spec, within=within, cap=PROFILE_ROWS).diagnostics)

    return _json(await _answer(request, state, opened, "tree-check", spec.structure_key(), check, slots=None), key)


@router.get("/{dataset_id}/tables/{table}/tree/rows", dependencies=[READS_DATASET])
async def table_tree_rows(
    request: Request, caller: CallerDep, state: StateDep, settings: SettingsDep, dataset_id: str, table: TableParam, query: Annotated[TreeNodeQuery, Query()]
) -> Response:
    """One page of the rows the tree's node ``key`` stands for (the rows at or below it; a "(itself)" leaf's, the rows
    at it alone), in the read the tree was drawn from: the rows the node's count counted, as the plain rows' Arrow
    answer."""
    asked("rows at or below a node", f"rows {query.offset + 1:,} to {query.offset + query.limit:,}")
    opened = await _open(state, caller, dataset_id, table, query.version)
    spec = TreeSpec.model_validate(query.model_dump(exclude={"key", "offset", "limit"}))
    key = query.tree_key()
    page_key = _key(opened, "tree-rows-page", f"{spec.structure_key()}\x00{key.encoded()}\x00{query.offset}\x00{query.limit}")
    if (unchanged := _unchanged(request, page_key)) is not None:
        return unchanged

    def members(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        return _members(*tree_members(ds, columns, spec, key, within=within))

    body = await _answer(request, state, opened, "tree-rows", f"{spec.structure_key()}\x00{key.encoded()}", members, slots=await derived_slots(state, settings))
    return await _page(opened, body, query.offset, query.limit, page_key)


class _Cell(BaseModel):
    """A document's media cell, as its dataset declares it."""

    model_config = ConfigDict(frozen=True)

    table: str
    table_id: tuple[str, ...]
    column: str
    doc_key: str
    doc: str
    source: SjobodSource | NamespaceSource | TablesSource
    #: The version of the documents table the read names (`workbench.lancekit.read_at`); none, its latest.
    version: str | None = None


async def _document_cell(state: AppState, caller: LakehouseCaller, dataset_id: str, doc: str, at: list[str] | None) -> _Cell:
    def located() -> _Cell:
        handle = dataset_handle(state, dataset_id, caller, at=at)
        binding = handle.declared.document
        if binding is None:
            raise NotFoundError("the dataset declares no documents table")
        return _Cell(
            table=binding.table,
            table_id=tuple(handle.table_id(binding.table)),
            column=binding.media_blob,
            doc_key=handle.declared.identity.doc_key,
            doc=validate_doc_key(handle.declared, doc),
            source=handle.source,
            version=handle.version_of(binding.table).written if isinstance(handle, PinnedHandle) else None,
        )

    return await run_in_threadpool(located)


class _Found(BaseModel):
    """The document's media as it is now: its row, and what tells its bytes from any that replace them."""

    row: int
    #: What an answer made of the bytes is kept and tagged under, beside the version of their table: nothing for the
    #: table's own, which that version holds; what was seen of a file outside it; and for an object in a store, of which
    #: nothing but its length is told (`OpenedBlob.seen`), that and which :data:`STORE_SECONDS` this is.
    bytes_are: str


#: How long an answer made of an object in a store outside its table stands, before the object is read again.
STORE_SECONDS = 300


def _find_media(cell: _Cell, ds: lance.LanceDataset, made: str) -> _Found:
    """The document's one cell opened as the caller: media its source does not admit (403), a file that is not there (404)
    or cannot be read (422) is refused here, by name, and `derive` is never asked."""
    if not is_blob_field(ds.schema.field(cell.column)):
        raise UnreadableMedia(f"the media column {cell.column!r} is not a blob column: {made} is decoded from a blob, read in ranges")
    found = scan(ds, columns=[], filter=key_is(ds.schema, cell.doc_key, cell.doc), with_row_id=True, limit=1)
    if found.num_rows == 0:
        raise NotFoundError(f"no document {cell.doc!r}")
    row = int(found.column("_rowid")[0].as_py())
    blob = open_cell(ds, cell.column, row, cell.source)
    if blob is None:
        raise NotFoundError(f"document {cell.doc!r} holds no {cell.column!r} payload")
    with contextlib.closing(blob.file):
        if not blob.external:
            return _Found(row=row, bytes_are="")
        return _Found(row=row, bytes_are=blob.seen or f"{blob.file.size()} in {math.floor(signed_media.now() / STORE_SECONDS)}")


def _derive_link(state: AppState, settings: ViewerSettings, subject: str, cell: _Cell, ds: lance.LanceDataset, made: str) -> tuple[Derive, str]:
    """`derive` and a link signed for the document's one cell, found as the caller (:func:`_find_media`)."""
    found = _find_media(cell, ds, made)
    if settings.derive_url is None:
        raise ServiceUnavailableError(f"this viewer names no derive to decode {made}: set VIEWER_DERIVE_URL")
    links = media_links(state)
    expires = math.floor(signed_media.now()) + DERIVE_LINK_SECONDS
    [link] = links.sign(
        [
            SignedBlob(
                source=cell.source.name,
                reader=subject,
                table=list(cell.table_id),
                version=TableAt.of(ds).written,
                row=found.row,
                column=cell.column,
                mime=None,
                exp=expires,
            )
        ]
    )
    return Derive(settings.derive_url, settings.derive_token_file), link


async def _media_picks(cell: _Cell, opened: _Opened, made: str) -> str:
    """The document and the bytes its media is now, as the key of an answer made of them names both."""
    found = await run_in_threadpool(_find_media, cell, opened.ds, made)
    return f"{cell.doc}\x00{found.bytes_are}"


@router.get("/{dataset_id}/documents/peaks", dependencies=[READS_DATASET])
async def document_peaks(
    request: Request,
    caller: CallerDep,
    subject: CurrentSubject,
    state: StateDep,
    settings: SettingsDep,
    dataset_id: str,
    doc: DocKeyParam,
    at: AtParam = None,
) -> Response:
    """The waveform of a document's sound (a recording, or a video's soundtrack): each bucket's peaks and RMS as levels on
    a decibel scale, decoded by `derive` from the document's media blob, which it reads through a link signed for that one
    cell (`viewer.services.waveform`, ADR 0043), and kept per (dataset, documents table, version, document, bytes) under the
    levels' own key, so no answer of another format is ever served from the cache. Read as the caller like every door
    here, the document id checked against the dataset's identity, and the cell opened as the caller, before anything is
    signed. Answers one Arrow row (`viewer.services.waveform.peaks_table`), the levels a binary column; 404 for a dataset
    with no documents table, a document it does not hold or an empty media cell, and for a media file that is not where
    its row resolves to (it names where it looked), 403 for media outside every location the dataset's source declares,
    and with the media door's reason when the door refused the link `derive` read with, 422 for media in a plain binary column, in no container FFmpeg reads or past the memory a decode may hold (`derive`
    says which), 502 naming the rule when `derive` answers something that is not a waveform (nothing of it kept), 503
    while `derive` is busy (its Retry-After) or where this viewer names none."""
    cell = await _document_cell(state, caller, dataset_id, doc, at)
    opened = await _open(state, caller, dataset_id, cell.table, cell.version)
    asked(f"the waveform of {cell.doc}")
    media = await _media_picks(cell, opened, "a waveform")
    if (unchanged := _unchanged(request, key := _key(opened, "levels-samples", media))) is not None:
        return unchanged

    def build(ds: lance.LanceDataset, _columns: list[ColumnView], within: Budget) -> bytes:
        derive, link = _derive_link(state, settings, subject, cell, ds, "a waveform")
        try:
            return arrow_body(peaks_table(derive.peaks(link, within.cancelled)))
        except StoppedWaiting as exc:
            raise Abandoned from exc

    # The decode is `derive`'s, under its own slots and memory; this pod holds the answer as it reads it, under its own.
    return tagged(await _answer(request, state, opened, "levels-samples", media, build, slots=await derive_slots(state)), key)


async def _kept_spectrogram(request: Request, state: AppState, settings: ViewerSettings, subject: str, opened: _Opened, cell: _Cell, media: str) -> pa.Table:
    """The coarse spectrogram build of the document's ``media``, kept (built by `derive` once, however many ask)."""

    def build(ds: lance.LanceDataset, _columns: list[ColumnView], within: Budget) -> bytes:
        derive, link = _derive_link(state, settings, subject, cell, ds, "a spectrogram")
        try:
            return arrow_body(kept_coarse(derive.spectrogram(link, within.cancelled)))
        except StoppedWaiting as exc:
            raise Abandoned from exc

    body = await _answer(request, state, opened, "spectrogram-coarse", media, build, slots=await derive_slots(state))
    return await run_in_threadpool(decode_arrow_body, body, max_bytes=len(body), framing="stream")


@router.get("/{dataset_id}/documents/spectrogram", dependencies=[READS_DATASET])
async def document_spectrogram(
    request: Request,
    caller: CallerDep,
    subject: CurrentSubject,
    state: StateDep,
    settings: SettingsDep,
    dataset_id: str,
    doc: DocKeyParam,
    at: AtParam = None,
) -> Response:
    """How a document's spectrogram is laid out (`viewer.services.spectrogram.plan_table`): its sample rate, the samples
    a base column spans, its bands and their frequencies, its levels and which of them are coarse, as one Arrow row.

    Behind the same permission check as the waveform, and built the same way: `derive` reads the document's media cell
    through a link signed for it and builds every coarse level in one pass (`derive.spectrogram`), which the viewer keeps
    per document version in its one answer budget, so it is built once. Refused as the waveform's door is: 404, 403,
    422 (`derive` says why), 502 naming the rule `derive`'s answer broke, 503 with Retry-After while every decode slot
    of `derive`'s is taken or where this viewer names none. Media with no sound answers a plan with ``audio`` false."""
    cell = await _document_cell(state, caller, dataset_id, doc, at)
    opened = await _open(state, caller, dataset_id, cell.table, cell.version)
    asked(f"the spectrogram of {cell.doc}, its plan")
    media = await _media_picks(cell, opened, "a spectrogram")
    if (unchanged := _unchanged(request, key := _key(opened, "spectrogram-plan", media))) is not None:
        return unchanged
    kept = await _kept_spectrogram(request, state, settings, subject, opened, cell, media)
    return tagged(arrow_body(plan_table(kept)), key)


@router.get("/{dataset_id}/documents/spectrogram/{level}/{tile}", dependencies=[READS_DATASET])
async def document_spectrogram_tile(
    request: Request,
    caller: CallerDep,
    subject: CurrentSubject,
    state: StateDep,
    settings: SettingsDep,
    dataset_id: str,
    doc: DocKeyParam,
    level: Annotated[int, Path(ge=0, lt=MAX_SPECTRUM_LEVELS)],
    tile: Annotated[int, Path(ge=0, le=MAX_TILE)],
    at: AtParam = None,
) -> Response:
    """Tile ``tile`` of level ``level`` of a document's spectrogram (`viewer.services.spectrogram.tile_table`): its
    columns' cells, ``bands`` bytes a column, column after column, as one Arrow row. A coarse level's tile is cut from
    the kept coarse build; a finer level's is `derive`'s build of that tile's stretch alone, kept on its own. 404 for a
    level or tile the plan does not hold, and refused otherwise as the plan's door is."""
    cell = await _document_cell(state, caller, dataset_id, doc, at)
    opened = await _open(state, caller, dataset_id, cell.table, cell.version)
    media = await _media_picks(cell, opened, "a spectrogram")
    picks = f"{media}\x00{level}\x00{tile}"
    asked(f"the spectrogram of {cell.doc}, level {level}, tile {tile}")
    if (unchanged := _unchanged(request, key := _key(opened, "spectrogram-tile", picks))) is not None:
        return unchanged
    # A finer tile kept already is answered as it is: the coarse build it was cut against may have been dropped from the
    # answers since, and is not built again for it.
    if isinstance(held := state.answers.get(key), bytes):
        return tagged(held, key)
    kept = await _kept_spectrogram(request, state, settings, subject, opened, cell, media)
    [plan] = kept.select(["audio", "columns", "coarse_level"]).to_pylist()
    if not plan["audio"]:
        raise NotFoundError("the media has no sound, so its spectrogram has no tiles")
    if level >= plan["coarse_level"]:
        return tagged(arrow_body(coarse_tile(kept, level, tile)), key)
    if tile * TILE_COLUMNS >= level_columns(plan["columns"], level):
        raise NotFoundError(f"level {level} has {-(-level_columns(plan['columns'], level) // TILE_COLUMNS)} tiles, not tile {tile}")

    def build(ds: lance.LanceDataset, _columns: list[ColumnView], within: Budget) -> bytes:
        derive, link = _derive_link(state, settings, subject, cell, ds, "a spectrogram")
        try:
            return arrow_body(finer_tile(derive.tile(link, level, tile, within.cancelled), plan["columns"]))
        except StoppedWaiting as exc:
            raise Abandoned from exc

    return tagged(await _answer(request, state, opened, "spectrogram-tile", picks, build, slots=await derive_slots(state)), key)
