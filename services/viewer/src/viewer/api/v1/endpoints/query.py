"""``POST /api/datasets/{id}/query``: a person's read-only query of a dataset, SQL over its tables or Cypher over its graph
(`viewer.services.queries`), ``/query/graph``, what an answer in Cypher draws (`viewer.services.drawn_answer`), and
``/query/items``, the dataset's items an answer names (`viewer.services.matches`).

The statement is the request's body, so it is in no address, no access log and no browser history. It reads as the
caller, behind the gate every read of a dataset is behind, at the versions ``at=`` names, else the latest. The answer is
one page as an Arrow IPC stream, the answer it is a page of in its metadata's ``page``
(`viewer.services.queries.QueryPage`). Leaving cancels: a request whose browser went away has its process killed.
"""

from __future__ import annotations

import hashlib
from collections.abc import Awaitable, Callable
from enum import StrEnum
from http import HTTPStatus
from typing import Annotated, Final

import lance
import pyarrow as pa
from fastapi import APIRouter, Depends, Request, Response
from starlette.concurrency import run_in_threadpool

from viewer.api.dependencies import DerivedSlotsDep, ScanSlotsDep
from viewer.api.security import READS_DATASET, CallerDep, CurrentSubject
from viewer.audit_actions import ViewerAuditAction
from viewer.schemas.graph import MOST_SHOWN, drawn_nodes, not_built
from viewer.services.dataset_graph import kept_graph
from viewer.services.drawn_answer import drawn_answer
from viewer.services.matches import rows_of_keys
from viewer.services.queries import (
    CUT_BY_BYTES,
    AnswerRequest,
    Cancelled,
    Query,
    QueryRequest,
    item_keys,
    opened_query,
    page_of,
    require_continued,
    run_query,
    told_of,
)
from viewer.services.query_text import Language, QueryRefused
from workbench.arrow_answers import arrow_answer, part, with_metadata
from workbench.build_slots import BuildsBusy, CallerGone, in_turn
from workbench.exceptions import DomainError, NotFoundError, ServiceUnavailableError
from workbench.governed.audit import AuditOutcome, audit
from workbench.lancekit.answers import UNKEPT, table_bytes
from workbench.lancekit.read_at import AtParam
from workbench.lancekit.read_summary import asked, cut
from workbench.lancekit.registry import DatasetHandle
from workbench.media.deps import StateDep
from workbench.media.read_route import ReadRoute, once_more
from workbench.media.state import dataset_handle
from workbench.signals import Counted


router = APIRouter(prefix="/api/datasets", tags=["datasets"], route_class=ReadRoute)


class QueryEnd(StrEnum):
    """How a person's query ended, as it is counted: one name for every rule that refused a statement, one for each bound
    that stopped it."""

    ANSWERED = "answered"
    CANCELLED = "cancelled"
    REFUSED = "refused"
    BUSY = "busy"
    MEMORY = "memory"
    DEADLINE = "deadline"
    BYTES = "bytes"
    FAILED = "failed"


QUERIES: Final = Counted(
    "workbench.queries",
    unit="{query}",
    description="People's own queries of a dataset, by language and how they ended.",
    labels={"language": Language, "outcome": QueryEnd},
)
#: The reasons of a refusal (`viewer.services.query_text.QueryRefused`) that are no rule of the statement's: a bound it
#: met, or its process ending with no answer.
_BOUNDS_MET: Final = {"memory": QueryEnd.MEMORY, "deadline": QueryEnd.DEADLINE, "bytes": QueryEnd.BYTES, "ended": QueryEnd.FAILED}

_LANGUAGES: Final = {Language.SQL: "SQL", Language.CYPHER: "Cypher"}


class _Asker:
    """Who asks a dataset a query, and at which versions."""

    def __init__(
        self, request: Request, caller: CallerDep, subject: CurrentSubject, state: StateDep, slots: DerivedSlotsDep, dataset_id: str, at: AtParam = None
    ) -> None:
        self.request, self.caller, self.subject = request, caller, subject
        self.state, self.slots, self.dataset_id, self.at = state, slots, dataset_id, at

    async def run(self, query: Query) -> pa.Table:
        """The whole answer of ``query``, kept or run now."""
        return await self.state.answers.get_or_build_async(
            query.key, lambda stop: run_query(query, stop), table_bytes, gone=self.request.is_disconnected, start=lambda: self.slots.acquire().release
        )

    async def answered(
        self,
        body: AnswerRequest,
        what: str,
        made: Callable[[DatasetHandle, Query, pa.Table], Awaitable[Response]],
    ) -> Response:
        """``made`` of the whole answer to ``body``'s statement, kept or run now, in a record of the audit trail that says how
        it ended; ``what`` says what of the answer is asked for."""
        opened: tuple[DatasetHandle, Query] | None = None

        def tell(outcome: AuditOutcome, ended: str, end: QueryEnd) -> None:
            QUERIES.add(language=body.language, outcome=end)
            audit(
                ViewerAuditAction.DATASET_QUERY,
                outcome,
                subject=self.subject,
                resource=self.dataset_id,
                tables=",".join(sorted(opened[1].tables)) if opened is not None else "",
                language=body.language.value,
                query_digest=hashlib.sha256(body.text.encode()).hexdigest(),
                ended=ended,
            )

        @once_more  # Here, so that a query whose tables changed since they were last read is one query on the trail.
        def open_it() -> tuple[DatasetHandle, Query]:
            handle = dataset_handle(self.state, self.dataset_id, self.caller, at=self.at)
            return handle, opened_query(handle, body)

        asked(f"{_LANGUAGES[body.language]}: {body.text}", *(f"${name} = {given.value}" for name, given in body.parameters.items()), what)
        try:
            opened = await run_in_threadpool(open_it)
            handle, query = opened
            response = await made(handle, query, await self.run(query))
        except CallerGone:
            tell(AuditOutcome.FAILURE, "cancelled", QueryEnd.CANCELLED)
            raise
        except Cancelled as exc:
            tell(AuditOutcome.FAILURE, "cancelled", QueryEnd.CANCELLED)
            raise ServiceUnavailableError("this query was stopped with the caller who asked it; ask again", headers={"Retry-After": "1"}) from exc
        except QueryRefused as exc:
            tell(AuditOutcome.FAILURE, exc.reason, _BOUNDS_MET.get(exc.reason, QueryEnd.REFUSED))
            raise
        except Exception as exc:
            refused = isinstance(exc, DomainError) and exc.status_code < HTTPStatus.INTERNAL_SERVER_ERROR
            end = QueryEnd.BUSY if isinstance(exc, BuildsBusy) else QueryEnd.REFUSED if refused else QueryEnd.FAILED
            tell(AuditOutcome.FAILURE, type(exc).__name__, end)
            raise
        tell(AuditOutcome.SUCCESS, "answered", QueryEnd.ANSWERED)
        return response


@router.post("/{dataset_id}/query", dependencies=[READS_DATASET])
async def query_dataset(asker: Annotated[_Asker, Depends()], body: QueryRequest) -> Response:
    """One page of what a statement answers. Refused 422 with the rule or the bound by name (``reason``) and, where it is
    known, the place in the text (``at``); 409 where a later page's rows are not the earlier one's; 503 with Retry-After
    while the pod's build slots are taken. Answers ``QueryPage``."""
    what = f"rows {body.offset + 1} to {body.offset + body.limit}"

    async def paged(_handle: DatasetHandle, _query: Query, answer: pa.Table) -> Response:
        return await run_in_threadpool(lambda: arrow_answer(page_of(answer, body), headers=UNKEPT))

    return await asker.answered(body, what, paged)


@router.post("/{dataset_id}/query/graph", dependencies=[READS_DATASET])
async def draw_answer(asker: Annotated[_Asker, Depends()], body: AnswerRequest) -> Response:
    """What an answer in Cypher draws: three Arrow parts, ``nodes`` and ``edges`` as the graph's subgraph answers them, the
    nodes in the order the answer's rows name them, and ``passages`` (``id``), those it names, which are not drawn: at most
    :data:`MOST_SHOWN`, ``more`` how many it leaves out. On the first, ``answer`` (the one drawn, as its pages name it), how
    many nodes it names (``named``), how many of them the graph as it was read does not hold (``missing``), whether every
    relationship among those drawn is, the answer naming none between them (``every``), and what that read left out
    (``cut``). An answer that names none draws none. Refused as the query itself is."""

    def drawing(handle: DatasetHandle, query: Query, answer: pa.Table) -> Response:
        page = told_of(answer, body)
        kept = None if query.graph is None else kept_graph(asker.state.answers, handle, asker.slots)
        if kept is None or query.graph is None:
            return not_built("nodes", "edges", "passages")
        graph = kept.structure
        drawn = drawn_answer(answer, [column.graph for column in page.columns], graph, query.graph)
        if len(drawn.nodes) + drawn.missing < drawn.named:
            cut("nodes an answer draws", f"{len(drawn.nodes):,} of {drawn.named:,}")
        listed = drawn.passages[:MOST_SHOWN]
        if more := len(drawn.passages) - len(listed):
            cut("passages an answer names", f"{len(listed):,} of {len(drawn.passages):,}")
        said = {"answer": page.answer, "named": drawn.named, "missing": drawn.missing, "every": drawn.every}
        if kept.cut is not None:
            said["cut"] = kept.cut
        return arrow_answer(
            part(drawn_nodes(graph.nodes(drawn.nodes)), "nodes", built=True, **said),
            part(graph.edges(drawn.relationships), "edges"),
            part(graph.passage_ids(listed), "passages", more=more),
            headers=dict(UNKEPT),
        )

    async def drawn(handle: DatasetHandle, query: Query, answer: pa.Table) -> Response:
        return await run_in_threadpool(drawing, handle, query, answer)

    return await asker.answered(body, "the nodes it names, drawn", drawn)


@router.post("/{dataset_id}/query/items", dependencies=[READS_DATASET])
async def answered_items(asker: Annotated[_Asker, Depends()], scans: ScanSlotsDep, body: AnswerRequest) -> Response:
    """The dataset's items an answer names, by the row id a map's points and a selection name them by (``rowid``), in the
    order its rows do: of an answer that holds every key column of an item under its own name, once. They are the items of
    the ``answer`` a page of its rows was of, with no second run. One of SQL that its bytes cut short is asked once more for
    those columns alone (`viewer.services.query_text.columns_of`), so that an answer of wide rows names as many items as one
    of narrow ones, and is refused 409 where the rows it held are not the first of that. The metadata says how many
    different items it names (``named``), how many of them the items' table holds none of (``missing``), and the bound
    that left rows out of the answer, whose items are then not named (``cut``).

    422 where the answer lacks a key column or holds one twice. Refused as the query itself is."""

    def keys(handle: DatasetHandle) -> tuple[lance.LanceDataset, list[str]]:
        declared = handle.declared
        if declared.search is None:
            raise NotFoundError(f"dataset {handle.id!r} declares no items a query could name")
        items = handle.dataset(declared.search.row_table)
        return items, [name for name in declared.identity.item_fields if name in items.schema.names]

    async def listed(handle: DatasetHandle, query: Query, answer: pa.Table) -> Response:
        page = told_of(answer, body)
        items, fields = await run_in_threadpool(keys, handle)
        naming = item_keys(answer, fields)
        if page.cut == CUT_BY_BYTES and query.language is Language.SQL:
            whole = await asker.run(await run_in_threadpool(opened_query, handle, body, fields))
            await run_in_threadpool(require_continued, whole, naming, page)
            page, naming = told_of(whole, body.model_copy(update={"answer": None})), whole
        # Of this request alone, and built through the answers for the stop they set once its caller has left.
        rowids, named, missing = await in_turn(
            lambda: asker.state.answers.get_or_build_async(
                None, lambda stop: rows_of_keys(items, naming, scans, stop), lambda _found: 0, gone=asker.request.is_disconnected
            ),
            asker.request.is_disconnected,
        )
        found = pa.table({"rowid": pa.array(rowids, pa.uint64())})
        return arrow_answer(with_metadata(found, named=named, missing=missing, cut=page.cut and page.cut.model_dump()), headers=UNKEPT)

    return await asker.answered(body, "the items it names", listed)


__all__ = ["router"]
