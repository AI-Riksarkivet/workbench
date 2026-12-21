"""A dataset's rows, a page at a time, for a dataset whose items ARE its rows.

A stamped dataset that declares no document (a corpus of texts: letters, notes, transcriptions with no picture or sound
behind them) has nothing the documents gallery (`GET /api/documents`) can list: each of its items is one row of its
declared row table. ``GET /api/rows`` lists those rows in the shape a search hit has (`atlas.hit_columns`), in the
table's own order at its current version, so the app browses them, opens one, and sends a page of them to a project
as it does search results.
"""

from typing import Final

from fastapi import APIRouter, Response

from viewer.api.security import READS_DATASET, CallerDep
from viewer.api.v1.endpoints.atlas import finalize_hits, hit_columns, hit_tables, read_hits
from viewer.api.v1.pagination import PaginationDep, page_of
from workbench.arrow_answers import arrow_body, with_metadata
from workbench.exceptions import NotFoundError
from workbench.lancekit.answers import IfNoneMatch, answer_bytes, keyed_reads
from workbench.lancekit.read_at import AtParam
from workbench.media.deps import DatasetParam, StateDep
from workbench.media.state import dataset_handle


router = APIRouter(prefix="/api", tags=["browse"])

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
    opened, key = keyed_reads(handle, [row_table, *hit_tables(handle)], "browse", pagination.offset, pagination.page_size)

    def build() -> bytes:
        ds = opened[row_table]
        # An unfiltered count is answered from the fragments' metadata, not a scan (`system.documents`).
        total = ds.count_rows()
        columns = hit_columns(declared, set(ds.schema.names))
        table = read_hits(handle, ds, columns, text_max=LISTED_TEXT_CHARS, limit=pagination.page_size, offset=pagination.offset)
        return arrow_body(with_metadata(finalize_hits(handle, table), page=page_of(total=total, params=pagination)))

    return answer_bytes(state.answers, key, if_none_match, build)
