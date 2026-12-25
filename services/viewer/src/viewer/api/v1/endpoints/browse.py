"""A dataset's rows, a page at a time, for a dataset whose items ARE its rows.

A stamped dataset that declares no document (a corpus of texts: letters, notes, transcriptions with no picture or sound
behind them) has nothing the documents gallery (`GET /api/documents`) can list: each of its items is one row of its
declared row table. ``GET /api/rows`` lists those rows in the shape a search hit has (`atlas.hit_columns`), in the
table's own order at its current version, so the app browses them, opens one, and sends a page of them to a project
as it does search results.

``GET /api/row`` is one row of a described dataset in full, named by the key a hit, an atlas point or a link carries: the
answer the plain table's row door gives (`plain_rows.read_row`), which a hit cannot ask since it carries no row id.
"""

from typing import Annotated, Final

import lance
from fastapi import APIRouter, Query, Response

from viewer.api.security import READS_DATASET, CallerDep
from viewer.api.v1.endpoints.atlas import finalize_hits, hit_columns, hit_tables, read_hits
from viewer.api.v1.endpoints.datasets import table_at
from viewer.api.v1.pagination import PaginationDep, page_of, rows_asked
from viewer.services.plain_rows import ROW_ID, read_row
from workbench.arrow_answers import arrow_body, with_metadata
from workbench.exceptions import NotFoundError
from workbench.lancekit.answers import IfNoneMatch, answer_bytes, keyed_reads
from workbench.lancekit.keys import doc_of_key, item_filter, key_is
from workbench.lancekit.read_at import AtParam
from workbench.lancekit.read_summary import asked, scan_batches
from workbench.media.deps import DatasetParam, StateDep
from workbench.media.read_route import ReadRoute
from workbench.media.state import dataset_handle


router = APIRouter(prefix="/api", tags=["browse"], route_class=ReadRoute)

#: The most characters of one text cell a listing answers; the item's own door (`/api/atlas/chunks/by-key`) reads it whole.
LISTED_TEXT_CHARS: Final = 8192


@router.get("/rows", dependencies=[READS_DATASET])
def rows(
    caller: CallerDep, state: StateDep, pagination: PaginationDep, dataset: DatasetParam = None, at: AtParam = None, if_none_match: IfNoneMatch = None
) -> Response:
    """The declared row table's rows as hits, paged (the shared offset bounds, `viewer.api.v1.pagination`): one Arrow IPC
    stream with the row table's own types, each text cell cut at the read to `LISTED_TEXT_CHARS` and a binary cell never
    read (`atlas.read_hits`), the page's envelope in the metadata's ``page``. A person's own read, tagged by the tables
    read (`workbench.lancekit.answers`), so kept by their browser alone (`private`) and revalidated on each use.

    404 for a dataset that declares no row table: there is nothing to list, and the app offers no browse of rows on it.
    """
    handle = dataset_handle(state, dataset, caller, at=at)
    declared = handle.declared
    if declared.search is None:
        raise NotFoundError(f"dataset {handle.id!r} declares no row table to list")
    row_table = declared.search.row_table
    asked(rows_asked(pagination))
    opened, key = keyed_reads(handle, [row_table, *hit_tables(handle)], "browse", pagination.offset, pagination.page_size)

    def build() -> bytes:
        ds = opened[row_table]
        # An unfiltered count is answered from the fragments' metadata, not a scan (`system.documents`).
        total = ds.count_rows()
        columns = hit_columns(declared, set(ds.schema.names))
        table = read_hits(handle, ds, columns, text_max=LISTED_TEXT_CHARS, limit=pagination.page_size, offset=pagination.offset)
        return arrow_body(with_metadata(finalize_hits(handle, table), page=page_of(total=total, params=pagination)))

    return answer_bytes(state.answers, key, if_none_match, build)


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
