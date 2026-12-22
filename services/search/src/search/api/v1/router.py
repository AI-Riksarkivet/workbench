"""Search endpoints — GET (query string) and POST (multipart, image upload).

Both handlers build a :class:`SearchSpec`, short-circuit empty input, and delegate to the framework-free
:func:`run_search`. An OPTIONAL ``dataset`` query param selects the dataset (``None`` → the default dataset). Metadata
filter params are not fields of their own: whatever names the dataset's descriptor lists under ``search.filterable``
are read from the query string / form, so ``?language=sv`` filters a corpus that declares ``language`` without this
module knowing the name. A document's chunks and alignments are the viewer's.

GET stays sync (threadpooled); POST is async to await the upload, then offloads
the blocking vLLM + Lance work. No ``from __future__ import annotations`` here:
FastAPI introspects these signatures at runtime, so the annotations stay real
objects.
"""

import logging
from typing import Annotated, Any

import pyarrow as pa
from fastapi import APIRouter, Depends, File, Form, Query, Request, Response, UploadFile
from pydantic import BaseModel, ConfigDict
from pydantic import ValidationError as PydanticValidationError
from starlette.concurrency import run_in_threadpool

from search.api.dependencies import EmbedderFactoryDep, RerankerFactoryDep, StateDep
from search.api.security import READS_DATASET, CallerDep, FanOut
from search.core.rate_limit import SEARCH_LIMIT, SEARCH_SCOPE, limiter
from search.services.answer_keys import search_key, searched_tables
from search.services.encoders.base import Deadline
from search.services.filters import extract_filters, search_in_words
from search.services.fuse import reciprocal_rank_fusion
from search.services.postprocess import postprocess_hits
from search.services.service import run_search
from search.services.similar import SimilarSpec, drop_seed, key_predicate, seed_vector
from search.services.spec import PostSearchSpec, SearchMode, SearchSpec
from search.services.target import resolve_target
from workbench.arrow_answers import arrow_answer
from workbench.exceptions import DomainError, UnprocessableError, ValidationError
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.answers import UNKEPT, AnswerKey, IfNoneMatch, compacted, keyed_reads, merged, moment_free, not_modified, table_bytes
from workbench.lancekit.capability_tables import TOPIC_FILTER
from workbench.lancekit.nearest import vector_search
from workbench.lancekit.read_at import AtParam
from workbench.lancekit.read_summary import asked
from workbench.lancekit.registry import DatasetHandle
from workbench.media.state import AppState, dataset_handle


logger = logging.getLogger(__name__)


router = APIRouter(prefix="/api", tags=["search"])

#: Cap on an uploaded query image, below the media apps' body ceiling (`MediaSettings.max_body_bytes`).
_MAX_IMAGE_BYTES = 25 * 1024 * 1024


def _filterable(handle: DatasetHandle, table: str | None = None) -> list[str]:
    """The filter fields the SELECTED searchable table declares.

    Table-aware, and it has to be: `filterable` lives on each `Search`, so reading the DEFAULT
    table's list while searching another would silently drop that table's own filters and silently
    accept the default's — filters that do not exist on the rows being searched.
    """
    search = handle.declared.search_named(table)
    return search.filterable if search is not None else []


class _Hits(BaseModel):
    """A search's hits and the key they are kept and tagged under (``None``: never kept, never tagged)."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    rows: pa.Table
    key: AnswerKey | None = None


def _search_key(state: AppState, handle: DatasetHandle, spec: SearchSpec, filters: dict[str, str], image_bytes: bytes | None) -> AnswerKey | None:
    """The key of this search's hits, read as the caller: the request's own authorization, before any kept answer."""
    return search_key(state.settings, handle, spec, filters, image_bytes)


def _cached_search(
    state: AppState,
    handle: DatasetHandle,
    spec: SearchSpec,
    filters: dict[str, str],
    image_bytes: bytes | None,
    get_embedder: Any,
    get_reranker: Any,
    key: AnswerKey | None,
) -> pa.Table:
    """The search's hits, kept under ``key`` in the pod's answers (blocking; the POST path offloads this whole call to
    the threadpool). ``run_search`` stays the single source of truth; the answers only keep its output."""

    def _run() -> pa.Table:
        return compacted(
            run_search(
                handle,
                get_embedder=get_embedder,
                get_reranker=get_reranker,
                spec=spec,
                filters=filters,
                image_bytes=image_bytes,
                deadline=Deadline(state.settings.models_deadline_seconds),
            )
        )

    return state.answers.get_or_build(key, _run, table_bytes)


def _answered(hits: _Hits, if_none_match: str | None) -> Response:
    """The hits as one Arrow IPC stream with their key's tag, or ``304`` where the browser holds them."""
    if (unchanged := not_modified(hits.key, if_none_match)) is not None:
        return unchanged
    return arrow_answer(hits.rows, headers=hits.key.headers if hits.key is not None else UNKEPT)


def _known_revision(request: Request) -> int | None:
    """The revision of the dataset's person-set descriptor the caller saw a save or a clear answer
    (``?descriptor_revision=``), which a read holding an older one checks before it answers
    (`workbench.lancekit.registry.DatasetRegistry.get`); anything but a positive integer names none."""
    named = request.query_params.get("descriptor_revision", "")
    return int(named) if named.isdigit() and 0 < int(named) < 2**62 else None


def _spec_from_query(request: Request) -> SearchSpec:
    """Bind ``SearchSpec`` from the flat query string OURSELVES — never via FastAPI's
    query-param-model pattern (``Annotated[SearchSpec, Query()]``).

    That pattern is BROKEN on the deployed FastAPI (0.140.13, measured 2026-08-07): under a real
    uvicorn socket the model never flattens — the server demands a single required ``spec`` param and
    422s every flat call — while ``TestClient`` binds the same
    request happily, so no in-process test can see it. Isolated by driving the identical app object
    through both paths inside the running pod. ``SearchSpec`` already owns validation, clamping and
    ``extra="ignore"`` (filters + ``corpus`` ride the same query string), so binding is one call; a
    type error (``n=abc``) surfaces as a clean problem body.
    """
    try:
        return SearchSpec.model_validate(dict(request.query_params))
    except PydanticValidationError as exc:
        raise ValidationError(str(exc)) from exc


@router.get("/search", dependencies=[READS_DATASET])
@limiter.shared_limit(SEARCH_LIMIT, scope=SEARCH_SCOPE)
def search_get(
    caller: CallerDep,
    request: Request,
    state: StateDep,
    get_embedder: EmbedderFactoryDep,
    get_reranker: RerankerFactoryDep,
    # FAN-OUT: `?corpus=a&corpus=b`. Each corpus is read as the caller, and one the lakehouse refuses is skipped.
    corpus: FanOut = None,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """The hits, one Arrow IPC stream of the rows as read, with their tables' own types (`docs/design/data-path.md` §5),
    tagged by the versions of the tables read and the question (`workbench.lancekit.answers`): the same search after no
    commit is answered ``304``."""
    spec = _spec_from_query(request)
    hits = _search_rows(caller, request, state, get_embedder, get_reranker, corpus, at, spec, if_none_match)
    return hits if isinstance(hits, Response) else _answered(hits, if_none_match)


def _search_rows(
    caller: LakehouseCaller,
    request: Request,
    state: AppState,
    get_embedder: Any,
    get_reranker: Any,
    corpus: list[str] | None,
    at: list[str] | None,
    spec: SearchSpec,
    if_none_match: str | None,
) -> _Hits | Response:
    if corpus is not None:
        if at:
            raise UnprocessableError("at= names the versions of one dataset's tables, and a fan-out over corpora reads each at its latest")
        # An empty list means the caller asked to fan out and may read NONE of them: an empty result
        # is the same shorter-list answer, not an error.
        return _fused_search(state, corpus, request, spec, get_embedder, get_reranker, caller, if_none_match) if corpus else _Hits(rows=pa.table({}))
    handle = dataset_handle(state, spec.dataset, caller, known_revision=_known_revision(request), at=at)
    filters = extract_filters(request.query_params, _filterable(handle, spec.table))
    # Empty-input short-circuit: only the topic facet triggers filter-only
    # browse (the Tree page contract); other filters without a query stay [].
    if not spec.q and not spec.q_vec and not filters.get(TOPIC_FILTER):
        return _Hits(rows=pa.table({}))
    asked(*search_in_words(spec, filters))
    key = _search_key(state, handle, spec, filters, None)
    if (unchanged := not_modified(key, if_none_match)) is not None:
        return unchanged
    return _Hits(rows=_cached_search(state, handle, spec, filters, None, get_embedder, get_reranker, key), key=key)


def _fused_search(
    state: AppState,
    corpora: list[str],
    request: Request,
    spec: SearchSpec,
    get_embedder: Any,
    get_reranker: Any,
    caller: LakehouseCaller,
    if_none_match: str | None,
) -> _Hits | Response:
    """Search several corpora and fuse the results by RECIPROCAL RANK.

    Not by score: BM25 is normalised per index and vector distances depend on the space, so
    `_score` from one corpus and `_score` from another are not comparable. Sorting a merged list by
    them produces an ordering that looks authoritative and means nothing — and nothing in the rows
    would show it. See `services/fuse.py`.

    Each corpus keeps its OWN filters, because `filterable` is declared per searchable table: a
    filter valid in one corpus may name a column another does not have. A corpus that refuses the
    request (unknown table, no search bindings) is SKIPPED with its reason logged rather than failing
    the whole fan-out — one misconfigured corpus should not take the others down with it.

    Every corpus is read as the caller first, and the fused hits are keyed by every key of the corpora read: the same
    fan-out after no commit to any of their tables is answered ``304``. Then each corpus's hits come from the pod's kept
    answers or are searched, sequentially: `run_search` is CPU- and IO-blocking and already offloaded by the caller.
    """
    corpora_read: dict[str, tuple[DatasetHandle, dict[str, str], AnswerKey | None]] = {}
    for dataset_id in dict.fromkeys(corpora):  # de-duplicated, order preserved
        try:
            handle = dataset_handle(state, dataset_id, caller)
            filters = extract_filters(request.query_params, _filterable(handle, spec.table))
            if not spec.q and not spec.q_vec and not filters.get(TOPIC_FILTER):
                continue
            corpora_read[dataset_id] = (handle, filters, _search_key(state, handle, spec, filters, None))
        except DomainError as exc:
            logger.warning("fan-out: skipping corpus %s — %s", dataset_id, exc)
    keys = {dataset_id: key for dataset_id, (_, _, key) in corpora_read.items() if key is not None}
    fused_key = merged(keys, "fused", spec.n) if corpora_read and len(keys) == len(corpora_read) else None
    asked(*search_in_words(spec, {field: value for _, filters, _ in corpora_read.values() for field, value in filters.items()}))
    if (unchanged := not_modified(fused_key, if_none_match)) is not None:
        return unchanged

    def fuse() -> pa.Table:
        ranked: list[pa.Table] = []
        key_fields: list[str] = []
        for dataset_id, (handle, filters, key) in corpora_read.items():
            try:
                hits = _cached_search(state, handle, spec, filters, None, get_embedder, get_reranker, key)
            except DomainError as exc:
                logger.warning("fan-out: skipping corpus %s — %s", dataset_id, exc)
                continue
            if hits.num_rows:
                # Every corpus's key fields: each is keyed by its own, which the others may not have (`fuse._identity`).
                key_fields = list(dict.fromkeys([*key_fields, *handle.declared.identity.key_fields]))
            ranked.append(hits)
        if not key_fields:
            return pa.table({})
        return compacted(reciprocal_rank_fusion(ranked, key_fields=key_fields, limit=spec.n))

    return _Hits(rows=state.answers.get_or_build(fused_key, fuse, table_bytes), key=fused_key)


def _post_spec(
    q: Annotated[str, Form()] = "",
    n: Annotated[int, Form()] = 20,
    mode: Annotated[str, Form()] = SearchMode.HYBRID.value,
    rerank: Annotated[bool, Form()] = False,
    rerank_n: Annotated[int, Form()] = 20,
    weight: Annotated[float | None, Form()] = None,
    fuzziness: Annotated[int, Form()] = 0,
    phrase: Annotated[bool, Form()] = False,
    q_vec: Annotated[str, Form()] = "",
    where: Annotated[str | None, Form()] = None,
    prefilter: Annotated[bool, Form()] = True,
) -> PostSearchSpec:
    """Marshal the multipart form fields into the spec model.

    A dependency (not an ``Annotated[…, Form()]`` model on the route) because a
    Form model next to a ``File()`` param makes FastAPI EMBED the model — it
    would then expect a literal ``spec`` form key instead of the flat fields.
    This keeps the wire shape flat and ``spec.py`` free of FastAPI imports. The
    descriptor-declared filter fields are read off the parsed form in the
    handler (Starlette caches it, so the second read is free).
    """
    return PostSearchSpec(
        q=q,
        n=n,
        mode=mode,
        rerank=rerank,
        rerank_n=rerank_n,
        weight=weight,
        fuzziness=fuzziness,
        phrase=phrase,
        q_vec=q_vec,
        where=where,
        prefilter=prefilter,
    )


@router.post("/search", dependencies=[READS_DATASET])
@limiter.shared_limit(SEARCH_LIMIT, scope=SEARCH_SCOPE)
async def search_post(
    caller: CallerDep,
    request: Request,
    state: StateDep,
    get_embedder: EmbedderFactoryDep,
    get_reranker: RerankerFactoryDep,
    spec: Annotated[PostSearchSpec, Depends(_post_spec)],
    image: Annotated[UploadFile | None, File()] = None,
    dataset: Annotated[str | None, Query(description="Dataset id (the configured default when omitted)")] = None,
    table: Annotated[str | None, Query(description="Searchable table name (the corpus default when omitted)")] = None,
    at: AtParam = None,
) -> Response:
    """The same hits as the GET for a query that carries an image, one Arrow IPC stream of rows, kept in the pod's answers
    as the GET's are. Untagged: a browser revalidates no POST."""
    image_bytes = None
    if image is not None:
        # Bound the read so a large multipart part can't be buffered whole
        # before validation.
        image_bytes = await image.read(_MAX_IMAGE_BYTES + 1)
        if len(image_bytes) > _MAX_IMAGE_BYTES:
            raise ValidationError(f"image upload exceeds {_MAX_IMAGE_BYTES // (1024 * 1024)} MB")
    # First resolution opens the Lance DB (blocking IO) — keep the loop free.
    handle = await run_in_threadpool(lambda: dataset_handle(state, dataset, caller, known_revision=_known_revision(request), at=at))
    form = await request.form()  # already parsed by FastAPI; cached by Starlette
    form_values = {k: v for k, v in form.items() if isinstance(v, str)}
    filters = extract_filters(form_values, _filterable(handle, table))
    # The POST takes `table` as a QUERY param (the form carries the spec fields), but `run_search`
    # reads `spec.table`. Setting it here is what makes the two agree — without it the selector
    # would filter by the right table's fields and then SEARCH the default one.
    spec = spec.model_copy(update={"table": table})
    if not spec.q and not spec.q_vec and not image_bytes and not filters.get(TOPIC_FILTER):
        return arrow_answer(pa.table({}))
    asked(*search_in_words(spec, filters), "with a picture" if image_bytes else None)
    # The cache lookup does blocking version reads and run_search makes blocking
    # vLLM (httpx) + Lance calls — offload the whole cached path off the event loop.

    def _hits() -> pa.Table:
        key = _search_key(state, handle, spec, filters, image_bytes)
        return _cached_search(state, handle, spec, filters, image_bytes, get_embedder, get_reranker, key)

    return arrow_answer(await run_in_threadpool(_hits), headers=UNKEPT)


def _run_similar(state: AppState, spec: SimilarSpec, handle: DatasetHandle, table: str | None) -> pa.Table:
    """The whole "more like this" path, off the event loop (every call below is blocking Lance IO)."""
    target = resolve_target(handle, table)

    # WHICH vector space. A named one must exist — falling back to the default would answer a
    # different question than the one asked ("visually similar" vs "semantically similar" are not
    # interchangeable), and the swap would be invisible in the results.
    if not target.vectors:
        raise ValidationError(f"corpus {target.dataset_id!r} declares no vector space — there is nothing to be similar in")
    if spec.space is not None and spec.space not in target.vectors:
        raise ValidationError(f"unknown vector space {spec.space!r}; this corpus declares {sorted(target.vectors)}")
    space = spec.space or next(iter(target.vectors))
    binding = target.vectors[space]

    vec_tbl = target.table_for(binding.table)
    if vec_tbl is None:
        # `resolve_target` degrades an unopenable binding table to absent so the OTHER search legs
        # still rank. Here it is the only leg, so absent means the request cannot be answered.
        raise ValidationError(f"vector table {binding.table!r} could not be opened")

    where = key_predicate(handle.declared, spec.key)
    vec = seed_vector(vec_tbl, where=where, column=binding.column)

    hits = vector_search(
        vec_tbl,
        vec,
        binding.column,
        payload_columns=target.payload_columns,
        n=spec.fetch_n,
        where=spec.where,
    )
    # The seed is its own nearest neighbour at distance 0. Dropped AFTER the search rather than
    # excluded in the WHERE, because a prefilter on the key would also cost the index.
    return postprocess_hits(drop_seed(hits, spec.key, target.key_fields).slice(0, spec.n), target)


@router.get("/search/similar", dependencies=[READS_DATASET])
@limiter.shared_limit(SEARCH_LIMIT, scope=SEARCH_SCOPE)
async def search_similar(
    caller: CallerDep,
    # `request` exists for slowapi, which requires it in the signature. THE SAME SCOPE as /search on
    # purpose: this route drives the same Lance ANN fan-out from a stored seed vector (no embedder,
    # so the GPU half is smaller — but a third unmetered door beside two metered ones is budget in
    # rotation, which is what the shared scope exists to prevent). Found unmetered by the adversarial
    # re-audit of the search closure, whose note claimed all three entry points were covered.
    request: Request,
    state: StateDep,
    key: Annotated[str, Query(description="The seed row, its identity fields joined by '/'")],
    n: Annotated[int, Query(ge=1, le=200, description="How many neighbours")] = 24,
    space: Annotated[str | None, Query(description="Declared vector space (the corpus's first when omitted)")] = None,
    where: Annotated[str | None, Query(description="Raw SQL filter, ANDed")] = None,
    dataset: Annotated[str | None, Query(description="Dataset id (the configured default when omitted)")] = None,
    table: Annotated[str | None, Query(description="Searchable table name (the corpus default when omitted)")] = None,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """ "More like this" — the k nearest rows to one the caller already has, as one Arrow IPC stream of hits (the
    search's own, `postprocess.postprocess_hits`).

    Search answers a query; the query for "another four hundred pages that look like this one" is
    the page itself. Its embedding is already in the table, and until now nothing could reach it.

    This is `open_browse.md` §3, the bulk surface's example-driven selector: pick one item, get a
    labelling batch. The atlas lasso is a second CALLER of this, not a second mechanism.

    The seed is excluded from its own results — it ranks first at distance 0, and a "more like this"
    whose best answer is the thing you clicked reads as broken.
    """
    # AUTHORIZED BEFORE THE SEED IS READ. This route takes a raw SQL `where` ANDed into the query;
    # the predicate stays — `duration > 60` is a real feature — but it can now only ever run against
    # the corpus TABLE this caller may read — `table=`, the same one `_run_similar` resolves rows from.
    spec = SimilarSpec(key=key, n=n, space=space, where=where)
    asked(f"the {n} rows nearest {key}", f"by {space}" if space else None, f"where {where}" if where else None)

    def _similar() -> _Hits | Response:
        handle = dataset_handle(state, dataset, caller, at=at)
        tables = searched_tables(handle, table)
        tagged_key = None
        if tables:
            # The seed's own vector is read from the table: no model is asked.
            _, answer_key = keyed_reads(handle, tables, "similar", spec.model_dump(mode="json"), table)
            tagged_key = moment_free(answer_key, spec.where)
        if (unchanged := not_modified(tagged_key, if_none_match)) is not None:
            return unchanged
        rows = state.answers.get_or_build(tagged_key, lambda: compacted(_run_similar(state, spec, handle, table)), table_bytes)
        return _Hits(rows=rows, key=tagged_key)

    hits = await run_in_threadpool(_similar)
    return hits if isinstance(hits, Response) else _answered(hits, None)
