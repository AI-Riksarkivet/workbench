"""System endpoints — the health badge, filterable columns, documents gallery.

Descriptor-driven: DB facts come from the resolved dataset handle, filterable columns are the
discovered scalar columns of the declared row table (vector, blob, and
alignments columns excluded), and the gallery projects the doc-level fields
the descriptor declares (metadata + doc key + duration) that actually exist
on the documents table.
"""

import logging
from typing import Any

import httpx
from fastapi import APIRouter
from pydantic import computed_field
from starlette.concurrency import run_in_threadpool

from viewer.api.security import READS_DATASET, CallerDep, CheckerDep, OptionalCallerDep
from viewer.api.v1.endpoints.chunks import alignments_binding
from viewer.api.v1.pagination import Page, PaginationDep, build_page
from viewer.schemas.system import ColumnKind, DbFacts, FilterColumn, HealthResponse, VllmPing
from workbench.exceptions import NotFoundError
from workbench.governed.deps import ANONYMOUS_SUBJECT
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.introspect import ColumnInfo
from workbench.lancekit.keys import validate_doc_key
from workbench.lancekit.predicate import eq
from workbench.lancekit.registry import DatasetHandle, table_dataset
from workbench.media.deps import DatasetParam, StateDep
from workbench.media.source_gate import admit
from workbench.media.state import AppState, dataset_handle


logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["system"])

#: A doc-level duration column, when the corpus has one (seconds). A reserved
#: contract name for the gallery projection, not a corpus binding.
DURATION_COLUMN = "duration"


@router.get("/health")
async def health(caller: OptionalCallerDep, check: CheckerDep, state: StateDep, dataset: DatasetParam = None) -> HealthResponse:
    """Frontend status badge: pings vLLM embed/rerank, reports DB facts; see :func:`_health`.

    The facts of a dataset whose source the workbench decides for are read only for one of its readers: an anonymous
    caller, or a person not declared, gets the probe's answer without them.
    """
    anonymous = caller.subject == ANONYMOUS_SUBJECT and getattr(state.settings, "oidc_enabled", False)
    # An anonymous caller under sign-in is admitted to nothing the workbench decides; the read refuses it like any other.
    reader = caller if anonymous else await admit(caller, state.settings.sources, check)
    return await run_in_threadpool(_health, reader, state, dataset)


def _health(caller: LakehouseCaller, state: AppState, dataset: str | None) -> HealthResponse:
    """Frontend status badge: pings vLLM embed/rerank, reports DB facts.

    ALWAYS 200 — this is the media plane's liveness/capability probe, not a dataset read. That
    contract is why this route is EXEMPT from the authentication its siblings carry: a 401/403
    here would recreate the red-dot regression below in a new costume. The corpus FACTS (table names,
    row counts) are read as the caller, so an anonymous caller, or one the lakehouse refuses, gets
    `db_error` and no facts while the probe still answers 200 with encoder reachability, which names
    no corpus.

    The dataset is OPTIONAL here, read after the pings: a probe that answered 404 when no dataset resolves
    could not tell "service down" from "nothing loaded" (observed live 2026-07-28: a console 404 on every
    page load and a status dot reading "backend unreachable" for a healthy service with nothing loaded).
    Encoder reachability is always reported (it does not depend on a dataset), and ``db`` is ``None`` with
    ``db_error`` saying no dataset could be read. The dataset-bound
    endpoints beside this one still 404 — that is correct for a read of a thing that isn't there; it is only
    wrong for the probe that asks whether anything is there at all.

    The probe answers anyone, so it names no exception, no message and no internal address: what failed, and
    where, is logged with its exception type, which tells a timeout from a refusal from a failed lookup.
    """
    # One pooled client per process (state.http); the module fallback only fires
    # for bare AppState constructions in unit tests.
    http = state.http if state.http is not None else httpx

    def _ping(url: str) -> VllmPing:
        try:
            r = http.get(f"{url}/health", timeout=1.5)
            return VllmPing(ok=r.status_code == 200)
        except (httpx.HTTPError, httpx.InvalidURL) as e:
            logger.info("health: %s did not answer (%s: %s)", url, type(e).__name__, str(e).split("\n")[0][:200])
            return VllmPing(ok=False)

    # Pinged FIRST and unconditionally: encoder reachability is what the search-mode gating reads and it
    # has nothing to do with whether a dataset is loaded.
    embed = _ping(state.settings.embed_url)
    rerank = _ping(state.settings.rerank_url)

    try:
        handle = dataset_handle(state, dataset, caller)
    except Exception as e:
        # NotFoundError (unknown id / missing-or-invalid descriptor) is the expected case on an
        # un-loaded corpus; anything else (a broken S3 endpoint, a corrupt manifest) is equally a
        # "no db facts" answer and equally not a reason to fail the probe.
        logger.info("health: no dataset resolved (%s: %s)", type(e).__name__, e)
        return HealthResponse(db=None, db_error="no dataset could be read", embed=embed, rerank=rerank)

    declared = handle.declared
    tables = handle.descriptor.tables
    row_table = declared.search.row_table if declared.search is not None else None
    row_info = tables.get(row_table) if row_table else None
    doc_info = tables.get(declared.document.table) if declared.document is not None else None
    return HealthResponse(
        db=DbFacts(
            # The dataset's catalog id: where a table lives on the store is the catalog's to know, not the badge's.
            path=handle.id,
            tables=sorted(tables),
            chunks=row_info.row_count if row_info is not None else 0,
            documents=doc_info.row_count if doc_info is not None else 0,
        ),
        embed=embed,
        rerank=rerank,
    )


def _column_kind(arrow_type: str) -> ColumnKind | None:
    """Friendly filter kind for a discovered Arrow type (None = not filterable).

    Works on the stringified type carried by :class:`ColumnInfo`; list/struct/binary/json fall
    through to None because they can't appear in a SQL filter anyway.
    """
    if arrow_type == "bool":
        return ColumnKind.boolean
    if arrow_type.startswith(("int", "uint")) or arrow_type in {"float", "double", "halffloat"}:
        return ColumnKind.number
    if arrow_type.startswith(("timestamp", "date32", "date64", "time32", "time64", "duration")):
        return ColumnKind.time
    if arrow_type in {"string", "large_string", "string_view"}:
        return ColumnKind.text
    return None


def _filterable(column: ColumnInfo, exclude: set[str]) -> ColumnKind | None:
    if column.name in exclude or column.vector_dim is not None or column.is_blob:
        return None
    return _column_kind(column.arrow_type)


@router.get("/columns", dependencies=[READS_DATASET])
def columns(caller: CallerDep, state: StateDep, dataset: DatasetParam = None) -> list[FilterColumn]:
    """Filterable scalar columns of the declared row table (name + friendly kind).

    Lets the UI show *what* can go in a WHERE filter. Vector / blob / list /
    alignments columns are omitted — they can't appear in a SQL filter anyway.
    """
    handle = dataset_handle(state, dataset, caller)
    declared = handle.declared
    if declared.search is None:
        return []
    info = handle.descriptor.tables.get(declared.search.row_table)
    if info is None:
        return []
    align = alignments_binding(declared)
    exclude = {align[1]} if align is not None and align[0] == declared.search.row_table else set()
    out: list[FilterColumn] = []
    for column in info.columns:
        kind = _filterable(column, exclude)
        if kind is not None:
            out.append(FilterColumn(name=column.name, type=kind))
    return out


class DocumentsPage(Page[dict[str, Any]]):
    """The shared page envelope plus `docs`, which mirrors `items`: the app's Results panel
    (`#lib/dock/panels/ResultsPanel.svelte`) and the old annotator app's `DataSelection.svelte` read it.
    """

    @computed_field
    @property
    def docs(self) -> list[dict[str, Any]]:
        return self.items


@router.get("/documents", dependencies=[READS_DATASET])
def documents(
    caller: CallerDep,
    state: StateDep,
    # THE ESTATE'S SHARED OFFSET PARAMS, and the reason they are a dependency rather than two
    # `Query(...)` arguments: `page: Query(ge=1)` bounds the page NUMBER and therefore bounds nothing
    # — `?page=1000000` derived an offset of 99,999,900 and was served. The guard has to run before
    # the body, which is the only place refusing is cheap. Wire names are unchanged (`page`,
    # `per_page`) and so is the 100 ceiling.
    pagination: PaginationDep,
    dataset: DatasetParam = None,
) -> DocumentsPage:
    """Documents gallery: the declared doc-level display fields, paged: a document's key, the titles and details the
    descriptor names that its table holds (the gallery names a document by its title, never by a column it was not
    given), and its duration."""
    handle = dataset_handle(state, dataset, caller)
    shown = _document_columns(handle)
    if shown is None:
        return DocumentsPage.model_validate(build_page([], total=0, params=pagination).model_dump())
    table, columns = shown
    ds = table_dataset(handle, table)
    # `count_rows()` STAYS unconditional. The audit proposed `total if page == 1 else None` and its own
    # verifier withdrew the cost model: an unfiltered Lance count is answered from fragment metadata,
    # not a table scan. Making `total` null on every later page would degrade the envelope for an
    # unproven saving.
    total = ds.count_rows()
    tbl = ds.to_table(columns=columns, limit=pagination.page_size, offset=pagination.offset)
    return DocumentsPage.model_validate(build_page(tbl.to_pylist(), total=total, params=pagination).model_dump())


@router.get("/documents/{doc_id}", dependencies=[READS_DATASET])
def document(caller: CallerDep, doc_id: str, state: StateDep, dataset: DatasetParam = None) -> dict[str, Any]:
    """One document's display fields, as the gallery lists them: what names an item opened from a link, which
    carries its key alone. 404 when the dataset declares no document or holds none by that key."""
    handle = dataset_handle(state, dataset, caller)
    doc_id = validate_doc_key(handle.declared, doc_id)
    shown = _document_columns(handle)
    if shown is None:
        raise NotFoundError("the dataset declares no document")
    table, columns = shown
    rows = table_dataset(handle, table).to_table(columns=columns, filter=eq(handle.declared.identity.doc_key, doc_id), limit=1).to_pylist()
    if not rows:
        raise NotFoundError("no document by that key")
    return rows[0]


def _document_columns(handle: DatasetHandle) -> tuple[str, list[str]] | None:
    """The document table and the columns a document is shown by (its key, the declared titles and details its table
    holds, its duration), or None when the dataset declares no document."""
    declared = handle.declared
    binding = declared.document
    info = handle.descriptor.tables.get(binding.table) if binding is not None else None
    if binding is None or info is None:
        return None
    wanted = [
        declared.identity.doc_key,
        *declared.display.title,
        *[m.field for m in declared.display.metadata],
        DURATION_COLUMN,
    ]
    return binding.table, [c for c in dict.fromkeys(wanted) if info.column(c) is not None]
