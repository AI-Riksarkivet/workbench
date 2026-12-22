"""``POST /api/datasets/{id}/query``: a person's read-only SQL over a dataset's tables (`viewer.services.sql_query`).

The statement is the request's body, so it is in no address, no access log and no browser history. It reads as the
caller, behind the gate every read of a dataset is behind, at the versions ``at=`` names, else the latest. The answer is
one page as an Arrow IPC stream, the answer it is a page of in its metadata's ``page``
(`viewer.services.sql_query.QueryPage`). Leaving cancels: a request whose browser went away has its process killed.
"""

from __future__ import annotations

import hashlib

import pyarrow as pa
from fastapi import APIRouter, Request, Response
from starlette.concurrency import run_in_threadpool

from viewer.api.dependencies import DerivedSlotsDep
from viewer.api.security import READS_DATASET, CallerDep, CurrentSubject
from viewer.audit_actions import ViewerAuditAction
from viewer.services.sql_query import Cancelled, Query, QueryRequest, opened_query, page_of, run_query
from viewer.services.sql_text import QueryRefused
from workbench.arrow_answers import arrow_answer
from workbench.exceptions import DomainError, ServiceUnavailableError
from workbench.governed.audit import AuditOutcome, audit
from workbench.lancekit.answers import UNKEPT, CallerGone, table_bytes
from workbench.lancekit.read_at import AtParam
from workbench.lancekit.read_summary import asked
from workbench.media.deps import StateDep
from workbench.media.state import dataset_handle


router = APIRouter(prefix="/api/datasets", tags=["datasets"])


@router.post("/{dataset_id}/query", dependencies=[READS_DATASET])
async def query_dataset(
    request: Request,
    body: QueryRequest,
    caller: CallerDep,
    subject: CurrentSubject,
    state: StateDep,
    slots: DerivedSlotsDep,
    dataset_id: str,
    at: AtParam = None,
) -> Response:
    """One page of what a statement answers. Refused 422 with the rule or the bound by name (``reason``) and, where it is
    known, the place in the text (``at``); 409 where a later page's rows are not the earlier one's; 503 with Retry-After
    while the pod's build slots are taken. Answers ``QueryPage``."""
    query: Query | None = None

    def opened() -> Query:
        return opened_query(dataset_handle(state, dataset_id, caller, at=at), body)

    def tell(outcome: AuditOutcome, ended: str) -> None:
        audit(
            ViewerAuditAction.DATASET_QUERY,
            outcome,
            subject=subject,
            resource=dataset_id,
            tables=",".join(sorted(query.tables)) if query is not None else "",
            sql_digest=hashlib.sha256(body.sql.encode()).hexdigest(),
            ended=ended,
        )

    asked(f"SQL: {body.sql}", f"rows {body.offset + 1} to {body.offset + body.limit}")
    try:
        query = await run_in_threadpool(opened)
        ready = query
        answer: pa.Table = await state.answers.get_or_build_async(
            ready.key,
            lambda stop: run_query(ready, stop),
            table_bytes,
            gone=request.is_disconnected,
            start=lambda: slots.acquire().release,
        )
        page = page_of(answer, body)
    except CallerGone:
        tell(AuditOutcome.FAILURE, "cancelled")
        raise
    except Cancelled as exc:
        tell(AuditOutcome.FAILURE, "cancelled")
        raise ServiceUnavailableError("this query was stopped with the caller who asked it; ask again", headers={"Retry-After": "1"}) from exc
    except QueryRefused as exc:
        tell(AuditOutcome.FAILURE, exc.reason)
        raise
    except DomainError as exc:
        tell(AuditOutcome.FAILURE, type(exc).__name__)
        raise
    tell(AuditOutcome.SUCCESS, "answered")
    return arrow_answer(page, headers=UNKEPT)


__all__ = ["router"]
