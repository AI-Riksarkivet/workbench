"""The search routes: by query string, by form with a picture, and by a row already found.

A dataset's filters are parameters named after the fields its searched table declares ``filterable``.
"""

import logging
from collections.abc import Callable, Generator, Mapping
from contextlib import contextmanager
from copy import copy
from typing import Annotated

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
from search.services.encoders.embedding import EmbeddingClient
from search.services.encoders.reranker import VLLMReranker
from search.services.filter_mistakes import mistakes_refused
from search.services.filters import build_where_clause, extract_filters, search_in_words
from search.services.fuse import reciprocal_rank_fusion
from search.services.postprocess import postprocess_hits
from search.services.service import run_search
from search.services.similar import KEY_SEP, SimilarSpec, drop_seed, seed_vector
from search.services.spec import MAX_QUERY_CHARS, PostSearchSpec, SearchMode, SearchSpec
from search.services.target import resolve_target
from workbench.arrow_answers import arrow_answer
from workbench.exceptions import DomainError, UnprocessableError, ValidationError
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.answers import UNKEPT, AnswerKey, IfNoneMatch, compacted, keyed_reads, merged, moment_free, not_modified, table_bytes
from workbench.lancekit.capability_tables import TOPIC_FILTER
from workbench.lancekit.keys import row_key_filter
from workbench.lancekit.nearest import vector_search
from workbench.lancekit.read_at import AtParam
from workbench.lancekit.read_summary import asked
from workbench.lancekit.registry import DatasetHandle
from workbench.media.state import AppState, dataset_handle


logger = logging.getLogger(__name__)


router = APIRouter(prefix="/api", tags=["search"])

#: The largest picture a search takes: under `MediaSettings.max_body_bytes`, so that a refusal can name this limit.
_MAX_IMAGE_BYTES = 25 * 1024 * 1024


def _filterable(handle: DatasetHandle, table: str | None = None) -> list[str]:
    """The filter fields that the searched table declares, which another table of the dataset may not have."""
    search = handle.declared.search_named(table)
    return search.filterable if search is not None else []


class _Hits(BaseModel):
    """A search's hits, and the key they are kept and tagged under (``None``: neither kept nor tagged)."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    rows: pa.Table
    key: AnswerKey | None = None


def _search_key(state: AppState, handle: DatasetHandle, spec: SearchSpec, filters: dict[str, str], image_bytes: bytes | None) -> AnswerKey | None:
    return search_key(state.settings, handle, spec, filters, image_bytes)


def _cached_search(
    state: AppState,
    handle: DatasetHandle,
    spec: SearchSpec,
    filters: dict[str, str],
    image_bytes: bytes | None,
    get_embedder: Callable[[], EmbeddingClient],
    get_reranker: Callable[[], VLLMReranker],
    key: AnswerKey | None,
) -> pa.Table:
    """The search's hits, kept under ``key`` or searched now. It blocks."""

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
    """The hits as one Arrow IPC stream, or a ``304`` where the browser already holds them."""
    if (unchanged := not_modified(hits.key, if_none_match)) is not None:
        return unchanged
    return arrow_answer(hits.rows, headers=hits.key.headers if hits.key is not None else UNKEPT)


def _known_revision(request: Request) -> int | None:
    """The revision of the dataset's description that the caller has seen saved, from ``?descriptor_revision=``.

    The registry reads the description again where it holds an older one. Anything but a positive integer names none.
    """
    named = request.query_params.get("descriptor_revision", "")
    return int(named) if named.isdigit() and 0 < int(named) < 2**62 else None


def _checked[Spec: SearchSpec](model: type[Spec], asked_for: Mapping[str, object]) -> Spec:
    """``asked_for`` as a search.

    Raises:
        ValidationError: A parameter has the wrong type, or a text is too long.
    """
    try:
        return model.model_validate(asked_for)
    except PydanticValidationError as exc:
        wrong = [
            f"the text to search for is longer than {MAX_QUERY_CHARS} characters"
            if e["type"] == "string_too_long"
            else f"{'.'.join(str(part) for part in e['loc'])}: {e['msg']}"
            for e in exc.errors()
        ]
        raise ValidationError("; ".join(wrong)) from exc


def _spec_from_query(request: Request) -> SearchSpec:
    """The search the query string asks for.

    Read here by hand, since FastAPI (0.140.13) takes a query model apart into its fields only where the model is the
    route's one query parameter, and this route has two more.
    """
    return _checked(SearchSpec, dict(request.query_params))


@router.get("/search", dependencies=[READS_DATASET])
@limiter.shared_limit(SEARCH_LIMIT, scope=SEARCH_SCOPE)
def search_get(
    caller: CallerDep,
    request: Request,
    state: StateDep,
    get_embedder: EmbedderFactoryDep,
    get_reranker: RerankerFactoryDep,
    corpus: FanOut = None,
    at: AtParam = None,
    if_none_match: IfNoneMatch = None,
) -> Response:
    """Answer the hits as one Arrow IPC stream, best first, with a tag that holds until a table read is written again."""
    spec = _spec_from_query(request)
    hits = _search_rows(caller, request, state, get_embedder, get_reranker, corpus, at, spec, if_none_match)
    return hits if isinstance(hits, Response) else _answered(hits, if_none_match)


def _search_rows(
    caller: LakehouseCaller,
    request: Request,
    state: AppState,
    get_embedder: Callable[[], EmbeddingClient],
    get_reranker: Callable[[], VLLMReranker],
    corpus: list[str] | None,
    at: list[str] | None,
    spec: SearchSpec,
    if_none_match: str | None,
) -> _Hits | Response:
    if corpus is not None:
        if at:
            raise UnprocessableError("at= names the versions of one dataset's tables, and a fan-out over corpora reads each at its latest")
        return _fused_search(state, corpus, request, spec, get_embedder, get_reranker, caller, if_none_match) if corpus else _Hits(rows=pa.table({}))
    handle = dataset_handle(state, spec.dataset, caller, known_revision=_known_revision(request), at=at)
    filters = extract_filters(request.query_params, _filterable(handle, spec.table))
    # Without a query only a topic is browsed. Any other filter alone finds nothing.
    if not spec.q and not spec.q_vec and not filters.get(TOPIC_FILTER):
        return _Hits(rows=pa.table({}))
    asked(*search_in_words(spec, filters))
    key = _search_key(state, handle, spec, filters, None)
    if (unchanged := not_modified(key, if_none_match)) is not None:
        return unchanged
    return _Hits(rows=_cached_search(state, handle, spec, filters, None, get_embedder, get_reranker, key), key=key)


@contextmanager
def _of(dataset_id: str) -> Generator[None]:
    """Name the dataset in what it refuses or fails with, for an answer that several datasets have a part in."""
    try:
        yield
    except DomainError as exc:
        # A copy, since every request that waited for one kept search is raised the same exception.
        named = copy(exc)
        named.detail = f"{dataset_id}: {exc.detail}"
        raise named from exc.__cause__


def _fused_search(
    state: AppState,
    corpora: list[str],
    request: Request,
    spec: SearchSpec,
    get_embedder: Callable[[], EmbeddingClient],
    get_reranker: Callable[[], VLLMReranker],
    caller: LakehouseCaller,
    if_none_match: str | None,
) -> _Hits | Response:
    """Search several datasets one after another, and fuse their hits by rank.

    Each is searched with the filters its own table declares. One that declares no search is left out. One that refuses the
    search, or fails, makes the whole answer that refusal or failure, since hits that lack a dataset look complete. The
    fused hits are kept and tagged only where the hits of every dataset read may be.
    """
    corpora_read: dict[str, tuple[DatasetHandle, dict[str, str], AnswerKey | None]] = {}
    for dataset_id in dict.fromkeys(corpora):
        with _of(dataset_id):
            handle = dataset_handle(state, dataset_id, caller)
            declared = handle.descriptor.declared
            if declared is None or declared.search is None:
                logger.info("fan-out: corpus %s declares no search", dataset_id)
                continue
            filters = extract_filters(request.query_params, _filterable(handle, spec.table))
            if not spec.q and not spec.q_vec and not filters.get(TOPIC_FILTER):
                continue
            corpora_read[dataset_id] = (handle, filters, _search_key(state, handle, spec, filters, None))
    keys = {dataset_id: key for dataset_id, (_, _, key) in corpora_read.items() if key is not None}
    fused_key = merged(keys, "fused", spec.n) if corpora_read and len(keys) == len(corpora_read) else None
    asked(*search_in_words(spec, {field: value for _, filters, _ in corpora_read.values() for field, value in filters.items()}))
    if (unchanged := not_modified(fused_key, if_none_match)) is not None:
        return unchanged

    def fuse() -> pa.Table:
        ranked: list[pa.Table] = []
        key_fields: list[str] = []
        for dataset_id, (handle, filters, key) in corpora_read.items():
            with _of(dataset_id):
                hits = _cached_search(state, handle, spec, filters, None, get_embedder, get_reranker, key)
            if hits.num_rows:
                # Each dataset names its own key fields, which the others may lack.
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
    """The search the form's fields ask for.

    They are listed one by one because beside a file FastAPI (0.140.13) expects a form model whole, in one field.
    """
    return _checked(
        PostSearchSpec,
        {
            "q": q,
            "n": n,
            "mode": mode,
            "rerank": rerank,
            "rerank_n": rerank_n,
            "weight": weight,
            "fuzziness": fuzziness,
            "phrase": phrase,
            "q_vec": q_vec,
            "where": where,
            "prefilter": prefilter,
        },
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
    """Answer the hits for a form, which may carry a picture, as one Arrow IPC stream with no tag."""
    image_bytes = None
    if image is not None:
        # An empty file is no picture. One byte past the limit is enough to refuse by.
        image_bytes = await image.read(_MAX_IMAGE_BYTES + 1) or None
        if image_bytes is not None and len(image_bytes) > _MAX_IMAGE_BYTES:
            raise ValidationError(f"image upload exceeds {_MAX_IMAGE_BYTES // (1024 * 1024)} MB")
    handle = await run_in_threadpool(lambda: dataset_handle(state, dataset, caller, known_revision=_known_revision(request), at=at))
    form = await request.form()  # the form FastAPI parsed, held by the request
    form_values = {k: v for k, v in form.items() if isinstance(v, str)}
    filters = extract_filters(form_values, _filterable(handle, table))
    # The table is named in the query string, and the rest of the search in the form.
    spec = spec.model_copy(update={"table": table})
    if not spec.q and not spec.q_vec and not image_bytes and not filters.get(TOPIC_FILTER):
        return arrow_answer(pa.table({}))
    asked(*search_in_words(spec, filters), "with a picture" if image_bytes else None)

    def _hits() -> pa.Table:
        key = _search_key(state, handle, spec, filters, image_bytes)
        return _cached_search(state, handle, spec, filters, image_bytes, get_embedder, get_reranker, key)

    return arrow_answer(await run_in_threadpool(_hits), headers=UNKEPT)


def _run_similar(spec: SimilarSpec, handle: DatasetHandle, table: str | None) -> pa.Table:
    """The hits nearest the seed row's own vector, without the seed. It blocks."""
    target = resolve_target(handle, table)

    # An unknown space is refused, since the rows nearest in another would answer another question.
    if not target.vectors:
        raise ValidationError(f"corpus {target.dataset_id!r} declares no vector space — there is nothing to be similar in")
    if spec.space is not None and spec.space not in target.vectors:
        raise ValidationError(f"unknown vector space {spec.space!r}; this corpus declares {sorted(target.vectors)}")
    space = spec.space or next(iter(target.vectors))
    binding = target.vectors[space]

    vec_tbl = target.tables[binding.table]
    lacking = [column for column in target.payload_columns if column not in vec_tbl.schema.names]
    if lacking:
        raise ValidationError(f"the rows nearest in {space!r} cannot be listed: its table {binding.table!r} holds no column {lacking[0]!r}")

    seed = row_key_filter(handle.declared, vec_tbl.schema, spec.key.split(KEY_SEP))
    vec = seed_vector(vec_tbl, where=seed, column=binding.column)
    where = build_where_clause(filters={}, filterable=(), raw=spec.where)
    with mistakes_refused(target.datasets[binding.table], where, written=spec.where):
        hits = vector_search(vec_tbl, vec, binding.column, payload_columns=target.payload_columns, n=spec.fetch_n, where=where)
    return postprocess_hits(drop_seed(hits, spec.key, target.key_fields).slice(0, spec.n), target)


@router.get("/search/similar", dependencies=[READS_DATASET])
@limiter.shared_limit(SEARCH_LIMIT, scope=SEARCH_SCOPE)
async def search_similar(
    caller: CallerDep,
    # slowapi refuses to decorate a route that takes no `request`.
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
    """Answer the rows nearest one already found, by that row's own vector, as one Arrow IPC stream of hits.

    The row itself is left out, and no model is asked.
    """
    spec = SimilarSpec(key=key, n=n, space=space, where=where)
    asked(f"the {n} rows nearest {key}", f"by {space}" if space else None, f"where {where}" if where else None)

    def _similar() -> _Hits | Response:
        handle = dataset_handle(state, dataset, caller, at=at)
        tables = searched_tables(handle, table)
        tagged_key = None
        if tables:
            _, answer_key = keyed_reads(handle, tables, "similar", spec.model_dump(mode="json"), table)
            tagged_key = moment_free(answer_key, spec.where)
        if (unchanged := not_modified(tagged_key, if_none_match)) is not None:
            return unchanged
        rows = state.answers.get_or_build(tagged_key, lambda: compacted(_run_similar(spec, handle, table)), table_bytes)
        return _Hits(rows=rows, key=tagged_key)

    hits = await run_in_threadpool(_similar)
    return hits if isinstance(hits, Response) else _answered(hits, None)
