"""The doors a person's set-up of a table nobody stamped reads through (`viewer.services.derived_views`).

Under ``/api/datasets/{id}/tables/{table}/``: ``profile`` is what a sample says of each column, which the set-up forms
suggest from; ``atlas`` the points the picked columns place (one Arrow IPC stream, as the stamped atlas's); ``graph``
the nodes and edges they link and ``tree`` the hierarchy they nest, each with what the read saw and cut;
``graph/check`` and ``tree/check`` what the picked columns hold in the profile's sample alone, which the form shows
before anything is drawn; and ``graph/rows`` and ``tree/rows`` the rows one node stands for, decided by the same code
that counted them. ``/api/datasets/{id}/documents/{doc}/peaks`` is a stamped dataset's document's waveform, decoded
from its media blob by `derive` (`viewer.services.waveform`, ADR 0043) and kept the same way.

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

import math
from collections.abc import Callable
from typing import Annotated

import lance
import numpy as np
import pyarrow as pa
from fastapi import APIRouter, Path, Query, Request, Response
from pydantic import BaseModel, ConfigDict
from starlette.concurrency import run_in_threadpool

from viewer.api.security import READS_DATASET, CallerDep, CurrentSubject, SettingsDep
from viewer.api.v1.endpoints.datasets import TableParam, table_at
from viewer.api.v1.endpoints.signed_media import media_links
from viewer.core.config import ViewerSettings
from viewer.services import signed_media
from viewer.services.derived_views import (
    PROFILE_ROWS,
    Abandoned,
    AtlasSpec,
    Budget,
    DerivedTree,
    GraphNodeQuery,
    GraphSpec,
    Picks,
    ReadExtent,
    TreeNodeQuery,
    TreeSpec,
    budget,
    build_atlas,
    build_graph,
    build_tree,
    graph_body,
    graph_kept,
    graph_members,
    graph_unkept,
    name_graph,
    name_tree,
    profile_table,
    strict_json,
    tree_json,
    tree_members,
)
from viewer.services.plain_rows import ColumnView, columns_of, page_of_rowids
from viewer.services.signed_media import SignedBlob
from viewer.services.waveform import Derive, StoppedWaiting, UnreadableMedia, peaks_table
from workbench.arrow_answers import arrow_answer, arrow_body
from workbench.build_slots import BuildSlots
from workbench.derived_media import DERIVE_LINK_SECONDS
from workbench.exceptions import NotFoundError, ServiceUnavailableError
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.answers import AnswerKey, TableRead, dataset_of, declared_digest, not_modified, request_digest, tagged
from workbench.lancekit.blob_reads import open_blob
from workbench.lancekit.blobs import is_blob_field
from workbench.lancekit.introspect import TableInfo
from workbench.lancekit.keys import validate_doc_key
from workbench.lancekit.predicate import eq
from workbench.media.deps import StateDep
from workbench.media.state import AppState, dataset_handle
from workbench.sources import NamespaceSource, RaskSource, TablesSource


router = APIRouter(prefix="/api/datasets", tags=["datasets"])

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


def _slots(state: AppState, settings: ViewerSettings) -> BuildSlots:
    if not isinstance(state.derived_slots, BuildSlots):
        state.derived_slots = BuildSlots("derived view", settings.derived_builds)
    return state.derived_slots


async def _open(state: AppState, caller: LakehouseCaller, dataset_id: str, table: str, version: int | None) -> _Opened:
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
    settings: ViewerSettings,
    table: _Opened,
    read: str,
    picks: str,
    build: Build,
    *,
    heavy: bool,
) -> bytes:
    """``build``'s answer for the opened table, kept in the pod's answers and built once (`workbench.lancekit.answers`);
    a ``heavy`` build takes a slot first, and a build every caller has left stops at its next check and keeps nothing.

    Raises:
        BuildsBusy: A heavy build is cold and every slot is taken (503 with Retry-After).
    """
    slots = _slots(state, settings)
    try:
        return await state.answers.get_or_build_async(
            _key(table, read, picks),
            lambda stop: build(table.ds, table.columns, budget(stop)),
            len,
            gone=request.is_disconnected,
            start=(lambda: slots.acquire().release) if heavy else None,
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


async def _page(opened: _Opened, body: bytes, offset: int, limit: int, key: AnswerKey) -> Response:
    """One page of a node's rows: one Arrow IPC stream as the plain rows' (`plain_rows.page_of_rowids`), the read they
    were decided over as the page's ``extent``, tagged by ``key``."""
    rowids, extent = _unmembers(body)
    page = await run_in_threadpool(page_of_rowids, opened.ds, opened.info, opened.qualified, rowids, offset, limit, extent=extent.model_dump(mode="json"))
    return arrow_answer(page, headers=key.headers)


@router.get("/{dataset_id}/tables/{table}/profile", dependencies=[READS_DATASET])
async def table_profile(
    request: Request, caller: CallerDep, state: StateDep, settings: SettingsDep, dataset_id: str, table: TableParam, picks: Annotated[Picks, Query()]
) -> Response:
    """What a sample of the table says of each column (its kind, distinct values, nulls, a path's separator, the key
    columns its values are found among, whether a vector can be projected), for the set-up forms to suggest from.
    Answers ``TableProfile``."""
    opened = await _open(state, caller, dataset_id, table, picks.version)
    if (unchanged := _unchanged(request, key := _key(opened, "profile", ""))) is not None:
        return unchanged

    def build(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        return strict_json(profile_table(ds, columns, table, within=within))

    return _json(await _answer(request, state, settings, opened, "profile", "", build, heavy=False), key)


@router.get("/{dataset_id}/tables/{table}/atlas", dependencies=[READS_DATASET])
async def table_atlas(
    request: Request, caller: CallerDep, state: StateDep, settings: SettingsDep, dataset_id: str, table: TableParam, spec: Annotated[AtlasSpec, Query()]
) -> Response:
    """The points the picked columns place, as one Arrow IPC stream: float16 ``x``/``y`` in ``[-1, 1]``, each point's
    ``rowid``, and a ``color`` and a ``label`` where picked; a vector column is projected to two dimensions. The
    schema's metadata says how much of the table was read, sampled and left out. 400 for a pick the table cannot
    answer, 503 with Retry-After while every build slot is taken."""
    opened = await _open(state, caller, dataset_id, table, spec.version)
    if (unchanged := _unchanged(request, key := _key(opened, "atlas", spec.cache_key()))) is not None:
        return unchanged

    def build(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        return build_atlas(ds, columns, spec, within=within)

    return tagged(await _answer(request, state, settings, opened, "atlas", spec.cache_key(), build, heavy=True), key)


@router.get("/{dataset_id}/tables/{table}/graph", dependencies=[READS_DATASET])
async def table_graph(
    request: Request, caller: CallerDep, state: StateDep, settings: SettingsDep, dataset_id: str, table: TableParam, spec: Annotated[GraphSpec, Query()]
) -> Response:
    """The nodes and edges the picked columns link (an edge table's from and to, or a self-referencing table's id and
    points-to), the heaviest kept, each node with its typed key and the rows naming it, and what the rows read say of
    them. The links are built once for every label and colour, which are read for the nodes drawn alone. Answers two
    Arrow parts, ``nodes`` and ``edges`` (`derived_views.graph_body`); 400 for a pick the table cannot answer, 503 with
    Retry-After while every slot is taken."""
    opened = await _open(state, caller, dataset_id, table, spec.version)
    if (unchanged := _unchanged(request, key := _key(opened, "graph-arrow", spec.cache_key()))) is not None:
        return unchanged

    def structure(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        return graph_kept(build_graph(ds, columns, spec, within=within))

    graph = graph_unkept(await _answer(request, state, settings, opened, "graph-structure", spec.structure_key(), structure, heavy=True))

    def named(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        within.check()
        return graph_body(name_graph(ds, columns, spec, graph))

    return tagged(await _answer(request, state, settings, opened, "graph-arrow", spec.cache_key(), named, heavy=False), key)


@router.get("/{dataset_id}/tables/{table}/graph/check", dependencies=[READS_DATASET])
async def table_graph_check(
    request: Request, caller: CallerDep, state: StateDep, settings: SettingsDep, dataset_id: str, table: TableParam, spec: Annotated[GraphSpec, Query()]
) -> Response:
    """What the picked columns hold in the profile's sample alone (``PROFILE_ROWS`` rows): the graph's diagnostics, which
    the set-up form shows before anything is drawn. Answers ``GraphDiagnostics``."""
    opened = await _open(state, caller, dataset_id, table, spec.version)
    if (unchanged := _unchanged(request, key := _key(opened, "graph-check", spec.structure_key()))) is not None:
        return unchanged

    def check(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        return strict_json(build_graph(ds, columns, spec, within=within, cap=PROFILE_ROWS).diagnostics)

    return _json(await _answer(request, state, settings, opened, "graph-check", spec.structure_key(), check, heavy=False), key)


@router.get("/{dataset_id}/tables/{table}/graph/rows", dependencies=[READS_DATASET])
async def table_graph_rows(
    request: Request, caller: CallerDep, state: StateDep, settings: SettingsDep, dataset_id: str, table: TableParam, query: Annotated[GraphNodeQuery, Query()]
) -> Response:
    """One page of the rows that name the graph's node ``key`` (as its from or to, or its id or points-to), in the read
    the graph was drawn from: the rows the node's count counted, as the plain rows' Arrow answer."""
    opened = await _open(state, caller, dataset_id, table, query.version)
    spec = GraphSpec.model_validate(query.model_dump(exclude={"key", "offset", "limit"}))
    page_key = _key(opened, "graph-rows-page", f"{spec.structure_key()}\x00{query.key}\x00{query.offset}\x00{query.limit}")
    if (unchanged := _unchanged(request, page_key)) is not None:
        return unchanged

    def members(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        return _members(*graph_members(ds, columns, spec, query.key, within=within))

    body = await _answer(request, state, settings, opened, "graph-rows", f"{spec.structure_key()}\x00{query.key}", members, heavy=True)
    return await _page(opened, body, query.offset, query.limit, page_key)


@router.get("/{dataset_id}/tables/{table}/tree", dependencies=[READS_DATASET])
async def table_tree(
    request: Request, caller: CallerDep, state: StateDep, settings: SettingsDep, dataset_id: str, table: TableParam, spec: Annotated[TreeSpec, Query()]
) -> Response:
    """The hierarchy the picked columns nest (an id and a parent, or one path), its largest branches kept, each node with
    its key and the rows at or below it, with its orphans, cycles and cuts counted. Answers ``DerivedTree``; 400 for a
    pick the table cannot answer, 503 with Retry-After while every slot is taken."""
    opened = await _open(state, caller, dataset_id, table, spec.version)
    if (unchanged := _unchanged(request, key := _key(opened, "tree-named", spec.cache_key()))) is not None:
        return unchanged

    def structure(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        return tree_json(build_tree(ds, columns, spec, within=within))

    tree = DerivedTree.model_validate_json(await _answer(request, state, settings, opened, "tree", spec.structure_key(), structure, heavy=True))

    def named(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        within.check()
        return tree_json(name_tree(ds, columns, spec, tree))

    return _json(await _answer(request, state, settings, opened, "tree-named", spec.cache_key(), named, heavy=False), key)


@router.get("/{dataset_id}/tables/{table}/tree/check", dependencies=[READS_DATASET])
async def table_tree_check(
    request: Request, caller: CallerDep, state: StateDep, settings: SettingsDep, dataset_id: str, table: TableParam, spec: Annotated[TreeSpec, Query()]
) -> Response:
    """What the picked columns hold in the profile's sample alone (``PROFILE_ROWS`` rows): the tree's diagnostics, which
    the set-up form shows before anything is drawn. Answers ``TreeDiagnostics``."""
    opened = await _open(state, caller, dataset_id, table, spec.version)
    if (unchanged := _unchanged(request, key := _key(opened, "tree-check", spec.structure_key()))) is not None:
        return unchanged

    def check(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        return strict_json(build_tree(ds, columns, spec, within=within, cap=PROFILE_ROWS).diagnostics)

    return _json(await _answer(request, state, settings, opened, "tree-check", spec.structure_key(), check, heavy=False), key)


@router.get("/{dataset_id}/tables/{table}/tree/rows", dependencies=[READS_DATASET])
async def table_tree_rows(
    request: Request, caller: CallerDep, state: StateDep, settings: SettingsDep, dataset_id: str, table: TableParam, query: Annotated[TreeNodeQuery, Query()]
) -> Response:
    """One page of the rows the tree's node ``key`` stands for (the rows at or below it; a "(itself)" leaf's, the rows
    at it alone), in the read the tree was drawn from: the rows the node's count counted, as the plain rows' Arrow
    answer."""
    opened = await _open(state, caller, dataset_id, table, query.version)
    spec = TreeSpec.model_validate(query.model_dump(exclude={"key", "offset", "limit"}))
    key = query.tree_key()
    page_key = _key(opened, "tree-rows-page", f"{spec.structure_key()}\x00{key.encoded()}\x00{query.offset}\x00{query.limit}")
    if (unchanged := _unchanged(request, page_key)) is not None:
        return unchanged

    def members(ds: lance.LanceDataset, columns: list[ColumnView], within: Budget) -> bytes:
        return _members(*tree_members(ds, columns, spec, key, within=within))

    body = await _answer(request, state, settings, opened, "tree-rows", f"{spec.structure_key()}\x00{key.encoded()}", members, heavy=True)
    return await _page(opened, body, query.offset, query.limit, page_key)


@router.get("/{dataset_id}/documents/{doc_id}/peaks", dependencies=[READS_DATASET])
async def document_peaks(
    request: Request,
    caller: CallerDep,
    subject: CurrentSubject,
    state: StateDep,
    settings: SettingsDep,
    dataset_id: str,
    doc_id: Annotated[str, Path(min_length=1, max_length=256)],
) -> Response:
    """The waveform of a document's sound (a recording, or a video's soundtrack): each bucket's peaks and RMS as levels on
    a decibel scale, decoded by `derive` from the document's media blob, which it reads through a link signed for that one
    cell (`viewer.services.waveform`, ADR 0043), and kept per (dataset, documents table, version, document) under the
    levels' own key, so no answer of another format is ever served from the cache. Read as the caller like every door
    here, the document id checked against the dataset's identity, and the cell opened as the caller, before anything is
    signed. Answers one Arrow row (`viewer.services.waveform.peaks_table`), the levels a binary column; 404 for a dataset
    with no documents table, a document it does not hold or an empty media cell, and for a media file that is not where
    its row resolves to (it names where it looked), 403 for media outside every location the dataset's source declares,
    and with the media door's reason when the door refused the link `derive` read with, 422 for media in a plain binary column, in no container FFmpeg reads or past the memory a decode may hold (`derive`
    says which), 502 naming the rule when `derive` answers something that is not a waveform (nothing of it kept), 503
    while `derive` is busy (its Retry-After) or where this viewer names none."""

    def located() -> tuple[str, list[str], str, str, str, RaskSource | NamespaceSource | TablesSource]:
        handle = dataset_handle(state, dataset_id, caller)
        binding = handle.declared.document
        if binding is None:
            raise NotFoundError("the dataset declares no documents table")
        doc = validate_doc_key(handle.declared, doc_id)
        return binding.table, handle.table_id(binding.table), binding.media_blob, handle.declared.identity.doc_key, doc, handle.source

    table, table_id, column, doc_key, doc, source = await run_in_threadpool(located)
    opened = await _open(state, caller, dataset_id, table, None)
    if (unchanged := _unchanged(request, key := _key(opened, "levels-samples", doc))) is not None:
        return unchanged

    def build(ds: lance.LanceDataset, _columns: list[ColumnView], within: Budget) -> bytes:
        if not is_blob_field(ds.schema.field(column)):
            raise UnreadableMedia(f"the media column {column!r} is not a blob column: a waveform is decoded from a blob, read in ranges")
        found = ds.to_table(columns=[], filter=eq(doc_key, doc), with_row_id=True, limit=1)
        if found.num_rows == 0:
            raise NotFoundError(f"no document {doc!r}")
        row = int(found.column("_rowid")[0].as_py())
        # Opened as the caller before anything is signed: media its source does not admit (403), a file that is not
        # there (404) or cannot be read (422) is refused here, by name, and `derive` is never asked.
        blob = open_blob(ds, column, row, source)
        if blob is None:
            raise NotFoundError(f"document {doc!r} holds no {column!r} payload")
        blob.close()
        if settings.derive_url is None:
            raise ServiceUnavailableError("this viewer names no derive to decode a waveform: set VIEWER_DERIVE_URL")
        derive, links = Derive(settings.derive_url, settings.derive_token_file), media_links(state)
        expires = math.floor(signed_media.now()) + DERIVE_LINK_SECONDS
        [link] = links.sign(
            [SignedBlob(source=source.name, reader=subject, table=table_id, version=int(ds.version), row=row, column=column, mime=None, exp=expires)]
        )
        try:
            return arrow_body(peaks_table(derive.peaks(link, within.cancelled)))
        except StoppedWaiting as exc:
            raise Abandoned from exc

    # Not a heavy build: the decode is `derive`'s, under its own slots and memory, and this pod holds only the answer.
    return tagged(await _answer(request, state, settings, opened, "levels-samples", doc, build, heavy=False), key)
