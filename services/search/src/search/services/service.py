"""Run one search over one dataset: embed the query, rank by the mode it names, and complete the hits.

``fts``, ``hybrid`` and ``all`` are refused where the dataset lacks what they rank by. Any other mode that it does not
declare finds nothing.
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

import httpx
import pyarrow as pa
from pydantic import BaseModel, ConfigDict

from search.services.encoders.base import Deadline
from search.services.filters import build_where_clause
from search.services.frames import frame_fts_search, frame_search
from search.services.fuse import reciprocal_rank_fusion
from search.services.postprocess import postprocess_hits
from search.services.rerank import rerank_by_text
from search.services.spec import SearchMode, SearchSpec
from search.services.target import SearchTarget, resolve_target
from workbench.exceptions import ServiceUnavailableError, ValidationError
from workbench.lancekit.nearest import VECTOR_MAX_NPROBES, VECTOR_NPROBES, VECTOR_REFINE_FACTOR, vector_search
from workbench.lancekit.query_errors import is_caller_input_error
from workbench.lancekit.read_summary import columns_read, scan, unmeasured


if TYPE_CHECKING:
    from collections.abc import Callable, Mapping

    from search.services.encoders.embedding import EmbeddingClient
    from search.services.encoders.reranker import VLLMReranker
    from workbench.lancekit.descriptor import FtsBinding, VectorBinding
    from workbench.lancekit.registry import DatasetHandle

logger = logging.getLogger(__name__)

__all__ = ["run_search"]


class SearchContext(BaseModel):
    """What each mode ranks with, resolved once for the search."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    target: SearchTarget
    get_reranker: Any  # Callable[[], VLLMReranker]
    spec: SearchSpec
    where: str | None
    #: What the cross-encoder scores hits against: ``q`` and ``q_vec`` together.
    rerank_query: str
    #: By when the search's calls to the model servers must all have answered.
    deadline: Deadline
    text_vec: Any | None = None
    image_vec: Any | None = None


def _maybe_rerank(ctx: SearchContext, hits: pa.Table) -> pa.Table:
    """``hits``, their head reranked where the search asks for it.

    Raises:
        ServiceUnavailableError: The reranker did not answer, or answered an error.
    """
    if not ctx.spec.rerank:
        return hits
    try:
        return rerank_by_text(
            ctx.get_reranker,
            ctx.rerank_query,
            hits,
            body_column=ctx.target.body_column,
            rerank_n=ctx.spec.rerank_n,
            n=ctx.spec.n,
            deadline=ctx.deadline,
        )
    except httpx.HTTPError as e:
        logger.warning("rerank call failed", exc_info=True)
        raise ServiceUnavailableError("rerank service unavailable") from e


def _lancedb(query: Any, target: SearchTarget) -> pa.Table:
    """The hits of a lancedb query, which reports no bytes read (`workbench.lancekit.read_summary`)."""
    unmeasured()
    columns_read(target.payload_columns)
    return query.to_arrow()


def _fts_binding(target: SearchTarget) -> FtsBinding:
    """The full-text column a search by keyword ranks by.

    Raises:
        ValidationError: The dataset declares none on the row table, whose rows the hits are.
    """
    fts = target.fts
    if fts is None or fts.table != target.row_table_name:
        raise ValidationError("keyword search is not configured for this dataset")
    return fts


def _query_vec(ctx: SearchContext, binding: VectorBinding) -> Any | None:
    """The query's vector for one space, or ``None`` where neither text nor a picture can search it.

    Text and pictures are embedded in one space, so a query with only one of them searches the other's columns too. A space
    of another encoder, such as one of voices, is out of reach of both.
    """
    if binding.query_encoder == "image":
        return ctx.image_vec if ctx.image_vec is not None else ctx.text_vec
    if binding.query_encoder == "text":
        return ctx.text_vec if ctx.text_vec is not None else ctx.image_vec
    return None


def _vector_leg(ctx: SearchContext, binding: VectorBinding, vec: Any, *, n: int) -> pa.Table:
    """The hits nearest ``vec`` in one space, ranked on the row table or on the frames that join to it."""
    target = ctx.target
    if binding.table == target.row_table_name:
        return vector_search(
            target.row_tbl,
            vec,
            binding.column,
            payload_columns=target.payload_columns,
            n=n,
            where=ctx.where,
            prefilter=ctx.spec.prefilter,
        )
    return frame_search(
        target.table_for(binding.table),
        target,
        vec,
        column=binding.column,
        n=n,
        where=ctx.where,
        scope_where=ctx.spec.where,
    )


def _search_fts(ctx: SearchContext) -> pa.Table:
    """Rank rows by keyword, as a phrase or with the misspellings ``fuzziness`` allows."""
    from lancedb.query import MatchQuery, PhraseQuery

    spec = ctx.spec
    fts = _fts_binding(ctx.target)
    if spec.phrase:
        fts_query = PhraseQuery(spec.q, fts.column)
    else:
        fts_query = MatchQuery(spec.q, fts.column, fuzziness=spec.fuzziness)
    try:
        qb = ctx.target.row_tbl.search(fts_query).select(["_score", *ctx.target.payload_columns]).limit(spec.n)
        if ctx.where:
            qb = qb.where(ctx.where, prefilter=spec.prefilter)
        raw = _lancedb(qb, ctx.target)
    except Exception as e:
        if not is_caller_input_error(e):
            raise
        logger.warning("fts search failed", exc_info=True)
        raise ValidationError("search failed") from e
    return _maybe_rerank(ctx, raw)


def _search_vector_mode(ctx: SearchContext) -> pa.Table:
    """Rank by the vector space the mode names, or find nothing where the query cannot search it.

    Hits of a picture space keep the order of their likeness and are never reranked by text.
    """
    binding = ctx.target.binding(ctx.spec.mode)
    if binding is None:
        return pa.table({})
    vec = _query_vec(ctx, binding)
    if vec is None:
        return pa.table({})
    hits = _vector_leg(ctx, binding, vec, n=ctx.spec.n)
    return _maybe_rerank(ctx, hits) if binding.query_encoder != "image" else hits


def _search_vector_fts_mode(ctx: SearchContext) -> pa.Table:
    """Rank a vector space's captions by keyword, for a mode named ``<key>_fts``."""
    key = ctx.spec.mode[: -len("_fts")]
    binding = ctx.target.binding(key)
    if binding is None or not binding.caption_source:
        return pa.table({})
    hits = frame_fts_search(
        ctx.target.table_for(binding.table),
        ctx.target,
        ctx.spec.q,
        column=binding.caption_source,
        n=ctx.spec.n,
        where=ctx.where,
        scope_where=ctx.spec.where,
    )
    return _maybe_rerank(ctx, hits)


def _row_text_binding(target: SearchTarget) -> VectorBinding | None:
    """The text space a hybrid search ranks by: ``semantic`` where the row table holds it, else the first it holds.

    Both legs of Lance's hybrid query read one table, so a text space on another table cannot take part.
    """
    semantic = target.binding(SearchMode.SEMANTIC)
    if semantic is not None and semantic.table == target.row_table_name:
        return semantic
    for binding in target.vectors.values():
        if binding.query_encoder == "text" and binding.table == target.row_table_name:
            return binding
    return None


def _search_hybrid(ctx: SearchContext) -> pa.Table:
    """Rank rows by keyword and by vector in one Lance query, fused by the request's weight or else by rank.

    Raises:
        ValidationError: There is no text to search for, the row table lacks a full-text column or a text space, or Lance
            refuses the query as the caller's mistake.
    """
    spec = ctx.spec
    target = ctx.target
    if ctx.text_vec is None:
        raise ValidationError("hybrid requires text query")
    fts = _fts_binding(target)
    binding = _row_text_binding(target)
    if binding is None:
        raise ValidationError("text embeddings are not built for this dataset")
    try:
        from lancedb.query import MatchQuery, PhraseQuery
        from lancedb.rerankers import LinearCombinationReranker, RRFReranker

        fusion = LinearCombinationReranker(weight=spec.weight) if spec.weight is not None else RRFReranker()
        if spec.phrase:
            fts_query = PhraseQuery(spec.q, fts.column)
        else:
            fts_query = MatchQuery(spec.q, fts.column, fuzziness=spec.fuzziness)
        # Lance refuses to choose where the table has several vector columns.
        qb = (
            target.row_tbl.search(query_type="hybrid", vector_column_name=binding.column)
            .vector(ctx.text_vec.tolist())
            .text(fts_query)
            .rerank(fusion)
            .minimum_nprobes(VECTOR_NPROBES)
            .maximum_nprobes(VECTOR_MAX_NPROBES)
            .refine_factor(VECTOR_REFINE_FACTOR)
            .select(target.payload_columns)
            .limit(spec.n)
        )
        if ctx.where:
            qb = qb.where(ctx.where, prefilter=spec.prefilter)
        raw = _lancedb(qb, ctx.target)
    except Exception as e:
        if not is_caller_input_error(e):
            raise
        logger.warning("hybrid search failed", exc_info=True)
        raise ValidationError("hybrid search failed") from e
    return _maybe_rerank(ctx, raw)


def _drop_or_raise(leg: str, exc: Exception) -> None:
    """Leave a failed leg out of an ``all`` search where the request caused the failure, and raise any other.

    One space that the query cannot search must not cost the hits of the rest. An outage must be raised, because hits that
    lack a ranking look complete. The log line is the only sign of a leg left out.
    """
    if not isinstance(exc, ValidationError) and not is_caller_input_error(exc):
        raise exc
    logger.warning("%s leg dropped from 'all' search", leg, exc_info=True)


def _search_all(ctx: SearchContext) -> pa.Table:
    """Rank by keyword and by every vector space the query can search, and fuse the rankings.

    Raises:
        ValidationError: Every leg was left out (:func:`_drop_or_raise`), so nothing was searched.
    """
    spec = ctx.spec
    target = ctx.target
    rankings: list[pa.Table] = []
    attempted = 0
    from lancedb.query import MatchQuery

    fts = target.fts
    if spec.q and fts is not None and fts.table == target.row_table_name:
        attempted += 1
        try:
            qb = target.row_tbl.search(MatchQuery(spec.q, fts.column, fuzziness=spec.fuzziness)).select(["_score", *target.payload_columns]).limit(spec.n * 3)
            if ctx.where:
                qb = qb.where(ctx.where, prefilter=spec.prefilter)
            rankings.append(_lancedb(qb, target))
        except Exception as exc:
            _drop_or_raise("fts", exc)

    for binding in target.vectors.values():
        vec = _query_vec(ctx, binding)
        if vec is None:
            continue
        attempted += 1
        try:
            rankings.append(_vector_leg(ctx, binding, vec, n=spec.n * 3))
        except Exception as exc:
            _drop_or_raise(f"vector {binding.column!r}", exc)

    if attempted and not rankings:
        raise ValidationError("no search leg could run this query")
    fused = reciprocal_rank_fusion(rankings, key_fields=target.key_fields)
    return _maybe_rerank(ctx, fused).slice(0, spec.n)


#: Every mode that is not named after a vector space.
_COMPOSITE_HANDLERS: dict[str, Callable[[SearchContext], pa.Table]] = {
    SearchMode.FTS.value: _search_fts,
    SearchMode.HYBRID.value: _search_hybrid,
    SearchMode.ALL.value: _search_all,
}


def _dispatch(ctx: SearchContext) -> pa.Table:
    """Rank by one of `_COMPOSITE_HANDLERS`, else by the vector space the mode names, or by its captions with ``_fts``."""
    mode = ctx.spec.mode
    composite = _COMPOSITE_HANDLERS.get(mode)
    if composite is not None:
        return composite(ctx)
    if mode.endswith("_fts"):
        return _search_vector_fts_mode(ctx)
    return _search_vector_mode(ctx)


def _mode_needs_query_vector(target: SearchTarget, mode: str) -> bool:
    """Whether ranking by ``mode`` takes the query's vector."""
    if mode in (SearchMode.HYBRID.value, SearchMode.ALL.value):
        return True
    if mode.endswith("_fts"):
        return False
    return target.binding(mode) is not None


def _query_dim(target: SearchTarget) -> int:
    """The length of the query's vectors: that of the ``semantic`` space, else of the first declared.

    Every space is searched with vectors of this one length.

    Raises:
        ValidationError: The table declares no vector space.
    """
    binding = target.binding(SearchMode.SEMANTIC.value) or next(iter(target.vectors.values()), None)
    if binding is None:
        raise ValidationError("the searched table declares no vector search")
    return binding.dim


def run_search(
    handle: DatasetHandle,
    *,
    get_embedder: Callable[[], EmbeddingClient],
    get_reranker: Callable[[], VLLMReranker],
    spec: SearchSpec,
    filters: Mapping[str, str] | None = None,
    image_bytes: bytes | None,
    deadline: Deadline,
) -> pa.Table:
    """Search one dataset, and answer its hits as `postprocess_hits` completes them.

    A request with neither text nor a picture lists the rows its filters match, unranked, or nothing where it has none.

    Raises:
        ValidationError: The dataset cannot answer the search, or Lance refuses the query as the caller's mistake.
        ServiceUnavailableError: The embedding server or the reranker did not answer within ``deadline``, or the frames
            could not be ranked.
        VersionGoneError: The read names a version that a table does not hold any more.
    """
    target = resolve_target(handle, spec.table)
    where = build_where_clause(
        filters=filters or {},
        filterable=target.filterable,
        topic_columns=target.topic_columns,
        raw=spec.where,
    )

    if not spec.q and not spec.q_vec and image_bytes is None:
        if not where:
            return pa.table({})
        try:
            raw = scan(target.row_ds, columns=target.payload_columns, filter=where, limit=spec.n)
        except Exception as e:
            if not is_caller_input_error(e):
                raise
            logger.warning("browse scan failed", exc_info=True)
            raise ValidationError("browse failed") from e
        return postprocess_hits(raw, target)

    text_vec = None
    image_vec = None
    if _mode_needs_query_vector(target, spec.mode):
        dim = _query_dim(target)
        client = get_embedder()
        vec_text = spec.q_vec or spec.q
        try:
            if vec_text:
                text_vec = client.embed_text([vec_text], dim=dim, deadline=deadline)[0]
            if image_bytes:
                image_vec = client.embed_image([image_bytes], dim=dim, deadline=deadline)[0]
        except Exception as e:
            logger.warning("embedding request failed", exc_info=True)
            raise ServiceUnavailableError("embedding service unavailable") from e

    ctx = SearchContext(
        target=target,
        get_reranker=get_reranker,
        spec=spec,
        where=where,
        rerank_query=" ".join(p for p in (spec.q, spec.q_vec) if p),
        deadline=deadline,
        text_vec=text_vec,
        image_vec=image_vec,
    )
    return postprocess_hits(_dispatch(ctx), target)
