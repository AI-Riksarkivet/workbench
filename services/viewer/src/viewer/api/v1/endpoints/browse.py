"""A dataset's rows, a page at a time, for a dataset whose items ARE its rows.

A stamped dataset that declares no document (a corpus of texts: letters, notes, transcriptions with no picture or sound
behind them) has nothing the documents gallery (`GET /api/documents`) can list: each of its items is one row of its
declared row table. ``GET /api/rows`` lists those rows in the shape a search hit has (`atlas.hit_columns`), in the
table's own order at its current version, so the app browses them, opens one, and sends a page of them to a project
as it does search results. Narrowed by filters it lists the rows of any described dataset that meet them, with no search.

``GET /api/columns`` says which of its columns a filter may name, and what each may be asked.

``GET /api/row`` is one row of a described dataset in full, named by the key a hit, an atlas point or a link carries: the
answer the plain table's row door gives (`plain_rows.read_row`), which a hit cannot ask since it carries no row id.
"""

import threading
from collections.abc import Callable
from typing import Annotated, Final

import lance
from fastapi import APIRouter, Query, Request, Response
from pydantic import TypeAdapter
from starlette.concurrency import run_in_threadpool

from viewer.api.dependencies import ScanSlotsDep
from viewer.api.security import READS_DATASET, CallerDep
from viewer.api.v1.endpoints.atlas import finalize_hits, hit_columns, hit_tables, read_hits
from viewer.api.v1.endpoints.chunks import alignments_binding
from viewer.api.v1.endpoints.datasets import table_at
from viewer.api.v1.pagination import PaginationDep, page_of, rows_asked
from viewer.schemas.browse import FilterColumn
from viewer.services.plain_rows import ROW_ID, RowsQuery, admitted, filterable_columns, read_row
from workbench.arrow_answers import arrow_body, with_metadata
from workbench.build_slots import in_turn
from workbench.exceptions import NotFoundError
from workbench.lancekit.answers import AnswerKey, IfNoneMatch, answer_bytes, keyed_reads, not_modified, tagged
from workbench.lancekit.descriptor import Search
from workbench.lancekit.keys import doc_of_key, item_filter, key_is
from workbench.lancekit.read_at import AtParam
from workbench.lancekit.read_summary import asked, scan_batches
from workbench.lancekit.registry import DatasetHandle
from workbench.lancekit.row_filters import FiltersParam, RowFilter
from workbench.media.deps import DatasetParam, StateDep
from workbench.media.read_route import ReadRoute
from workbench.media.state import dataset_handle


router = APIRouter(prefix="/api", tags=["browse"], route_class=ReadRoute)

#: The most characters of one text cell a listing answers; the item's own door (`/api/atlas/chunks/by-key`) reads it whole.
LISTED_TEXT_CHARS: Final = 8192


@router.get("/rows", dependencies=[READS_DATASET])
async def rows(
    request: Request,
    caller: CallerDep,
    state: StateDep,
    slots: ScanSlotsDep,
    pagination: PaginationDep,
    filters: FiltersParam = None,
    table: Annotated[str | None, Query(max_length=256, description="The declared search whose rows are listed; its default when none.")] = None,
    dataset: DatasetParam = None,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """The declared row table's rows as hits, those that meet every ``filter`` where any is given, paged (the shared offset
    bounds, `viewer.api.v1.pagination`): one Arrow IPC stream with the row table's own types, each text cell cut at the
    read to `LISTED_TEXT_CHARS` and a binary cell never read (`atlas.read_hits`), the page's envelope in the metadata's
    ``page``, with whether its ``total`` was ``counted`` whole (`viewer.services.plain_rows.admitted`). A person's own read,
    tagged by the tables read (`workbench.lancekit.answers`), so kept by their browser alone (`private`) and revalidated on
    each use. A filtered read stops once every caller waiting for it has left.

    404 for a dataset that declares no row table: there is nothing to list, and the app offers no browse of rows on it.
    """
    query = RowsQuery(offset=pagination.offset, limit=pagination.page_size, filters=RowFilter.parse(filters))
    asked(*(one.words for one in query.filters), rows_asked(pagination))

    def _open() -> tuple[AnswerKey, Callable[[threading.Event | None], bytes]]:
        handle = dataset_handle(state, dataset, caller, at=at)
        declared = handle.declared
        search = declared.search_named(table)
        if search is None:
            raise NotFoundError(f"dataset {handle.id!r} declares no row table to list")
        row_table = search.row_table
        opened, key = keyed_reads(handle, [row_table, *hit_tables(handle)], "browse", search.name, query.model_dump(mode="json"))

        def build(stop: threading.Event | None) -> bytes:
            ds = opened[row_table]
            columns = hit_columns(declared, set(ds.schema.names))
            if query.filters:
                rowids, total, counted = admitted(ds, handle.descriptor.tables[row_table], query, slots, stop)
                found = read_hits(handle, ds, columns, text_max=LISTED_TEXT_CHARS, rowids=rowids.to_pylist())
            else:
                # An unfiltered count is answered from the fragments' metadata, not a scan (`system.documents`).
                total, counted = ds.count_rows(), True
                found = read_hits(handle, ds, columns, text_max=LISTED_TEXT_CHARS, limit=query.limit, offset=query.offset)
            page = {**page_of(total=total, params=pagination), "counted": counted}
            return arrow_body(with_metadata(finalize_hits(handle, found, search), page=page))

        return key, build

    key, build = await run_in_threadpool(_open)
    if not query.filters:
        return await run_in_threadpool(lambda: answer_bytes(state.answers, key, if_none_match, lambda: build(None)))
    if (unchanged := not_modified(key, if_none_match)) is not None:
        return unchanged
    return tagged(await in_turn(lambda: state.answers.get_or_build_async(key, build, len, gone=request.is_disconnected), request.is_disconnected), key)


_FILTER_COLUMNS: Final = TypeAdapter(list[FilterColumn])


@router.get("/columns", dependencies=[READS_DATASET], response_model=list[FilterColumn])
def columns(
    caller: CallerDep,
    state: StateDep,
    table: Annotated[str | None, Query(max_length=256, description="The declared search whose items are filtered; its default when none.")] = None,
    dataset: DatasetParam = None,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """The columns of the dataset's items a filter may name, each with the operators its type offers
    (`workbench.lancekit.row_filters`), those the description names first. A column whose filter would read or hold more
    than its bounds is left out (`viewer.services.plain_rows.filterable_columns`), and so are the word timings. Tagged by the
    items' table as it was read, and kept."""
    handle = dataset_handle(state, dataset, caller, at=at)
    declared = handle.declared
    search = declared.search_named(table)
    asked("the columns a filter may name")
    opened, key = keyed_reads(handle, [search.row_table] if search is not None else [], "columns", table)

    def build() -> bytes:
        return _FILTER_COLUMNS.dump_json([] if search is None else _filter_columns(handle, search, opened[search.row_table]))

    return answer_bytes(state.answers, key, if_none_match, build, media_type="application/json")


def _filter_columns(handle: DatasetHandle, search: Search, ds: lance.LanceDataset) -> list[FilterColumn]:
    declared, names = handle.declared, set(ds.schema.names)
    channels = [column for space in declared.atlas if space.table == search.row_table for channel in space.channels if (column := channel.source(names))]
    described = list(dict.fromkeys([*search.filterable, *channels, *hit_columns(declared, names)]))
    timings = alignments_binding(declared)
    offered = [
        FilterColumn(name=c.name, arrow_type=c.arrow_type, kind=c.kind, operators=c.operators, described=c.name in described)
        for c in filterable_columns(ds, handle.descriptor.tables[search.row_table])
        if timings != (search.row_table, c.name)
    ]
    return sorted(offered, key=lambda c: described.index(c.name) if c.described else len(described))


@router.get("/row", dependencies=[READS_DATASET])
def row(
    caller: CallerDep,
    state: StateDep,
    key: Annotated[
        list[str],
        Query(min_length=1, max_length=16, description="The item's key: its document's, then a value for each other key field, in the descriptor's order."),
    ],
    table: Annotated[str | None, Query(max_length=256, description="The declared search whose rows the key names; its default when none.")] = None,
    dataset: DatasetParam = None,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """The row ``key`` names, in full: one Arrow IPC stream of one row as the plain table's row door answers it, every
    column with its Arrow type and its cell bounded as there (`viewer.services.plain_rows.read_row`), the table it is of
    named in the metadata's ``page``. It is the declared search's row by its whole key; where that table holds none, the
    document's by the doc key, which is what an item opened as a whole document (a gallery's, a dataset of documents
    alone) names. Tagged by the tables read (`workbench.lancekit.answers`).

    404 for a search the dataset does not declare, and where neither table holds a row by the key; 422 for a key of
    another shape than the descriptor's.
    """
    handle = dataset_handle(state, dataset, caller, at=at)
    declared = handle.declared
    search = declared.search_named(table)
    if search is None and table is not None:
        raise NotFoundError(f"dataset {handle.id!r} declares no search {table!r}")
    documents = declared.document.table if declared.document is not None and declared.document.table in handle.descriptor.tables else None
    named = [name for name in (search.row_table if search is not None else None, documents) if name is not None]
    if not named:
        raise NotFoundError(f"dataset {handle.id!r} declares no table a key names a row of")
    opened, answer = keyed_reads(handle, named, "row-by-key", table, *key)

    asked(f"the row {' / '.join(key)}")
    doc = doc_of_key(declared, key)
    wanted = [(search.row_table, item_filter(declared, opened[search.row_table].schema, key))] if search is not None else []
    if documents is not None:
        wanted.append((documents, key_is(opened[documents].schema, declared.identity.doc_key, doc)))

    def build() -> bytes:
        for name, where in wanted:
            rowid = rowid_of(opened[name], where)
            if rowid is not None:
                ds, info = table_at(handle, name, None)
                return arrow_body(read_row(ds, info, handle.qualified_table(name), rowid, handle.source))
        raise NotFoundError(f"dataset {handle.id!r} holds no row by the key {', '.join(key)}")

    return answer_bytes(state.answers, answer, if_none_match, build)


def rowid_of(ds: lance.LanceDataset, where: str) -> int | None:
    """The Lance row id of the first row ``where`` admits, or None.

    The scan reads the key columns alone and stops at the first batch holding a match: ``to_table(limit=1)`` does not
    stop it (measured 2026-12-21 on pylance 15.0.0 over 200 fragments of 5,000 rows, a match in the first fragment:
    ``analyze_plan`` reports all 200 fragments and 1,000,000 rows scanned, 3 MB of the key columns read and none of the
    2 GB text column, in 20.6 ms; stopped at its first batch, 1.9 ms). A scalar index on a key column narrows the scan
    to the fragments it names (one fragment, 15 KB read, with a BTREE on the document key)."""
    for batch in scan_batches(ds, columns=[], filter=where, with_row_id=True, limit=1):
        if batch.num_rows:
            return int(batch.column(ROW_ID)[0].as_py())
    return None
