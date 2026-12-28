"""An item's nearest neighbours: ``GET /api/neighbours`` (`viewer.services.neighbours`)."""

import threading
from collections.abc import Callable
from typing import Annotated

import pyarrow as pa
from fastapi import APIRouter, Query, Request, Response

from viewer.api.dependencies import ScanSlotsDep, TimedReadDep
from viewer.api.security import READS_DATASET, CallerDep
from viewer.api.v1.endpoints.atlas import finalize_hits, hit_columns, hit_tables, read_hits
from viewer.api.v1.endpoints.browse import LISTED_TEXT_CHARS, rowid_of
from viewer.api.v1.endpoints.datasets import table_at
from viewer.services.neighbours import MAX_NEIGHBOURS, ROW_ID, Compared, in_order, nearest_to
from workbench.arrow_answers import arrow_body, with_metadata
from workbench.build_slots import in_turn
from workbench.exceptions import NotFoundError
from workbench.lancekit.answers import AnswerKey, IfNoneMatch, keyed_reads, not_modified, tagged
from workbench.lancekit.keys import item_filter
from workbench.lancekit.nearest import NothingToCompare, no_vectors, similarity_binding
from workbench.lancekit.predicate import and_, eq, or_
from workbench.lancekit.read_at import AtParam
from workbench.lancekit.read_summary import asked
from workbench.media.deps import DatasetParam, StateDep
from workbench.media.read_route import ReadRoute
from workbench.media.state import dataset_handle


router = APIRouter(prefix="/api", tags=["neighbours"], route_class=ReadRoute)


@router.get("/neighbours", dependencies=[READS_DATASET])
async def neighbours(
    request: Request,
    caller: CallerDep,
    state: StateDep,
    slots: ScanSlotsDep,
    timed: TimedReadDep,
    key: Annotated[
        list[str],
        Query(min_length=1, max_length=16, description="The item's key: its document's, then a value for each other key field, in the descriptor's order."),
    ],
    n: Annotated[int, Query(ge=1, le=MAX_NEIGHBOURS)] = 24,
    dataset: DatasetParam = None,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """The items nearest the one ``key`` names, nearest first and itself left out: one Arrow IPC stream of their rows as a
    listing answers them (`viewer.api.v1.endpoints.browse.rows`), each with Lance's ``_distance``; how they were compared
    in the metadata's ``neighbours`` (`viewer.services.neighbours.Compared`), what the distance is among it. A dataset that
    declares no vectors, and an item that holds none, answer no rows and say ``why``. Tagged by the tables read
    (`workbench.lancekit.answers`); a scan nobody waits for is not started.

    404 for a dataset that lists no rows and for an item it does not hold; 422 for a key of another shape than the
    descriptor's; 400 where the vectors no index covers are more than a scan may read; 503 with Retry-After where another
    scan outlasts its turn (`workbench.build_slots.in_turn`), and 503 where the read outlasts its time
    (`workbench.lancekit.timed_reads`).
    """

    asked(f"the {n} rows nearest {' / '.join(key)}")
    timed.doing = "finding an item's neighbours"

    def _open() -> tuple[AnswerKey, Callable[[threading.Event | None], bytes]]:
        handle = dataset_handle(state, dataset, caller, at=at)
        declared = handle.declared
        if declared.search is None:
            raise NotFoundError(f"dataset {handle.id!r} declares no row table to list neighbours from")
        search, row_table = declared.search, declared.search.row_table
        binding = similarity_binding(declared)
        opened, answer = keyed_reads(handle, dict.fromkeys([row_table, *hit_tables(handle), *([binding.table] if binding else [])]), "neighbours", n, *key)
        rows = opened[row_table]
        own = item_filter(declared, rows.schema, key)

        def body(hits: pa.Table, compared: Compared) -> bytes:
            return arrow_body(with_metadata(hits, neighbours=compared.model_dump(mode="json")))

        def none(why: str, compared: Compared) -> bytes:
            hits = finalize_hits(handle, read_hits(handle, rows, hit_columns(declared, set(rows.schema.names)), limit=0), search)
            return body(hits.append_column("_distance", pa.nulls(0, pa.float32())), compared.model_copy(update={"why": why}))

        def build(stop: threading.Event | None) -> bytes:
            if rowid_of(rows, own) is None:
                raise NotFoundError(f"dataset {handle.id!r} holds no row by the key {', '.join(key)}")
            if binding is None:
                return none(no_vectors(handle.descriptor), Compared())
            ds, info = table_at(handle, binding.table, None)
            vectors = f"{binding.table}.{binding.column}"
            try:
                found = nearest_to(ds, info, declared, binding, key, n, slots, stop)
            except NothingToCompare as nothing:
                return none(str(nothing), Compared(vectors=vectors, model=binding.model))
            if found.rows.num_rows == 0:
                return none(f"{vectors} holds no other item's vector", found.compared)
            fields = declared.identity.key_fields
            wanted = (
                f"{ROW_ID} IN ({', '.join(str(int(r)) for r in found.rows.column(ROW_ID).to_pylist())})"
                if binding.table == row_table
                else or_(*(and_(*(eq(field, row[field]) for field in fields)) for row in found.rows.select(fields).to_pylist()))
            )
            hits = read_hits(handle, rows, hit_columns(declared, set(rows.schema.names)), filter=wanted, text_max=LISTED_TEXT_CHARS)
            return body(in_order(finalize_hits(handle, hits, search), found.rows, fields), found.compared)

        return answer, lambda stop: timed.within(lambda: build(stop))

    answer, build = await timed.run(_open, request.is_disconnected)
    if (unchanged := not_modified(answer, if_none_match)) is not None:
        return unchanged

    async def shared() -> bytes:
        return await in_turn(lambda: state.answers.get_or_build_async(answer, build, len, gone=request.is_disconnected), request.is_disconnected)

    return tagged(await timed.shared(shared), answer)
