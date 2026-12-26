"""Run one search over one dataset: embed the query, rank by the mode it names, and complete the hits.

``fts``, ``hybrid`` and ``all`` are refused where the dataset lacks what they rank by, and so is any mode it was described
with that its tables cannot rank by. Any other mode finds nothing.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping
from typing import TYPE_CHECKING, Any

import httpx
import numpy as np
import pyarrow as pa
from lance.query import MatchQuery, PhraseQuery
from pydantic import BaseModel, ConfigDict

from search.services.encoders.base import Deadline
from search.services.encoders.image import image_to_data_url
from search.services.encoders.reranker import VLLMReranker
from search.services.filter_mistakes import mistakes_refused
from search.services.filters import build_where_clause
from search.services.frames import frame_fts_search, frame_search
from search.services.fuse import reciprocal_rank_fusion
from search.services.hybrid import fused_by_rank, fused_by_weight
from search.services.keyword import keyword_search
from search.services.postprocess import postprocess_hits
from search.services.rerank import rerank_by_text
from search.services.spec import SearchMode, SearchSpec
from search.services.target import SearchTarget, resolve_target
from workbench.exceptions import ServiceUnavailableError, ValidationError
from workbench.lancekit.cells import ROW_ID, as_it_is, read_found, shortened
from workbench.lancekit.nearest import vector_search


if TYPE_CHECKING:
    from search.services.encoders.embedding import EmbeddingClient
    from workbench.lancekit.descriptor import FtsBinding, VectorBinding
    from workbench.lancekit.registry import DatasetHandle

logger = logging.getLogger(__name__)

__all__ = ["run_search"]


class SearchContext(BaseModel):
    """What each mode ranks with, resolved once for the search."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    target: SearchTarget
    get_reranker: Callable[[], VLLMReranker]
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


def _fts_binding(target: SearchTarget) -> FtsBinding:
    """The full-text column a search by keyword ranks by.

    Raises:
        ValidationError: The dataset declares none.
    """
    if target.fts is None:
        raise ValidationError("keyword search is not configured for this dataset")
    return target.fts


def _query_vec(ctx: SearchContext, binding: VectorBinding) -> np.ndarray | None:
    """The query's vector for one space, or ``None`` where neither text nor a picture can search it.

    Text and pictures are embedded in one space, so a query with only one of them searches the other's columns too. A space
    of another encoder, such as one of voices, is out of reach of both.
    """
    if binding.query_encoder == "image":
        return ctx.image_vec if ctx.image_vec is not None else ctx.text_vec
    if binding.query_encoder == "text":
        return ctx.text_vec if ctx.text_vec is not None else ctx.image_vec
    return None


def _vector_leg(ctx: SearchContext, binding: VectorBinding, vec: np.ndarray, *, n: int) -> pa.Table:
    """The hits nearest ``vec`` in one space, ranked on the row table or on the frames that join to it."""
    target = ctx.target
    if binding.table == target.row_table_name:
        return vector_search(
            target.row_ds,
            vec,
            binding.column,
            payload_columns=target.payload_columns,
            n=n,
            where=ctx.where,
            prefilter=ctx.spec.prefilter,
        )
    return frame_search(
        target.datasets[binding.table],
        target,
        vec,
        column=binding.column,
        n=n,
        where=ctx.where,
        scope_where=ctx.spec.where,
    )


def _keyword_query(ctx: SearchContext, column: str) -> MatchQuery | PhraseQuery:
    """The search's words as a phrase, or with the misspellings ``fuzziness`` allows.

    Raises:
        ValidationError: A phrase is asked of a text index that keeps no word positions to find one by.
    """
    spec = ctx.spec
    if not spec.phrase:
        return MatchQuery(spec.q, column, fuzziness=spec.fuzziness)
    if not ctx.target.finds_phrases:
        raise ValidationError("this dataset's text index keeps no word positions, so it cannot find a phrase")
    return PhraseQuery(spec.q, column)


def _keyword_leg(ctx: SearchContext, fts: FtsBinding, *, n: int) -> pa.Table:
    """The best ``n`` rows by keyword."""
    return keyword_search(
        ctx.target.row_ds,
        _keyword_query(ctx, fts.column),
        payload_columns=ctx.target.payload_columns,
        n=n,
        where=ctx.where,
        prefilter=ctx.spec.prefilter,
    )


def _search_fts(ctx: SearchContext) -> pa.Table:
    """Rank rows by keyword."""
    return _maybe_rerank(ctx, _keyword_leg(ctx, _fts_binding(ctx.target), n=ctx.spec.n))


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
        ctx.target.datasets[binding.table],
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

    Both rankings of a hybrid search are of one table's rows, so a text space on another table cannot take part.
    """
    semantic = target.binding(SearchMode.SEMANTIC)
    if semantic is not None and semantic.table == target.row_table_name:
        return semantic
    for binding in target.vectors.values():
        if binding.query_encoder == "text" and binding.table == target.row_table_name:
            return binding
    return None


def _search_hybrid(ctx: SearchContext) -> pa.Table:
    """Rank rows by keyword and by vector, fused by the request's weight or else by rank.

    Raises:
        ValidationError: There is no text to search for, the row table lacks a full-text column or a text space, or its text
            index cannot find the phrase asked for.
    """
    spec = ctx.spec
    target = ctx.target
    if ctx.text_vec is None:
        raise ValidationError("hybrid requires text query")
    fts = _fts_binding(target)
    binding = _row_text_binding(target)
    if binding is None:
        raise ValidationError("text embeddings are not built for this dataset")
    if binding.column not in target.row_ds.schema.names:
        raise ValidationError("text embeddings are not built for this dataset")
    query = _keyword_query(ctx, fts.column)
    leg: dict[str, Any] = {"payload_columns": target.payload_columns, "n": spec.n, "where": ctx.where, "prefilter": spec.prefilter}
    # By the distance the column's index was built for, since no other ranking of this space is compared with it.
    nearest = vector_search(target.row_ds, ctx.text_vec, binding.column, metric=None, with_row_id=True, **leg)
    keyword = keyword_search(target.row_ds, query, with_row_id=True, **leg)
    fused = fused_by_rank(nearest, keyword, n=spec.n) if spec.weight is None else fused_by_weight(nearest, keyword, weight=spec.weight, n=spec.n)
    return _maybe_rerank(ctx, fused)


def _search_all(ctx: SearchContext) -> pa.Table:
    """Rank by keyword and by every vector space the query can search, and fuse the rankings.

    One ranking that fails fails the search, because hits that lack a ranking look complete.
    """
    spec, target = ctx.spec, ctx.target
    rankings: list[pa.Table] = []
    if spec.q and target.fts is not None:
        rankings.append(_keyword_leg(ctx, target.fts, n=spec.n * 3))
    for binding in target.vectors.values():
        vec = _query_vec(ctx, binding)
        if vec is not None:
            rankings.append(_vector_leg(ctx, binding, vec, n=spec.n * 3))
    fused = _maybe_rerank(ctx, reciprocal_rank_fusion(rankings, key_fields=target.key_fields))
    # A table with no columns has as many rows as it is sliced to (pyarrow 25.0.0), and no ranking may find a hit.
    return fused.slice(0, spec.n) if fused.num_rows else fused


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
    if mode == SearchMode.HYBRID.value:
        return True
    if mode == SearchMode.ALL.value:
        return bool(target.vectors)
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


def _embedded(
    target: SearchTarget, spec: SearchSpec, image_bytes: bytes | None, get_embedder: Callable[[], EmbeddingClient], deadline: Deadline
) -> tuple[np.ndarray | None, np.ndarray | None]:
    """The vectors of the search's text and of its picture, each ``None`` where there is none or the mode ranks by none.

    Raises:
        ValidationError: The file sent as a picture is not one that can be read.
        ServiceUnavailableError: The embedding server did not answer within ``deadline``.
    """
    if not _mode_needs_query_vector(target, spec.mode):
        return None, None
    dim = _query_dim(target)
    text = spec.q_vec or spec.q
    # Read before the server is asked, so that a file that is no picture is told from a server that is away.
    picture = image_to_data_url(image_bytes) if image_bytes else None
    client = get_embedder()
    try:
        text_vec = client.embed_text([text], dim=dim, deadline=deadline)[0] if text else None
        image_vec = client.embed_image([picture], dim=dim, deadline=deadline)[0] if picture else None
    except Exception as e:
        logger.warning("embedding request failed", exc_info=True)
        raise ServiceUnavailableError("embedding service unavailable") from e
    return text_vec, image_vec


def _ranking_filtered(target: SearchTarget, spec: SearchSpec) -> dict[str, Any]:
    """The one ranking of the row table whose hits the filter is applied to, as a scan takes it, or nothing where the filter
    comes first or the search ranks in several ways."""
    if spec.prefilter:
        return {}
    if spec.mode == SearchMode.FTS.value:
        return {"full_text_query": {"columns": [target.fts.column], "query": spec.q}} if target.fts is not None else {}
    binding = target.binding(spec.mode)
    if binding is None or binding.table != target.row_table_name:
        return {}
    return {"nearest": {"column": binding.column, "q": np.zeros(binding.dim, np.float32), "k": 1}}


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
        ValidationError: The dataset cannot answer the search, or the person's filter or picture is wrong.
        ServiceUnavailableError: The embedding server or the reranker did not answer within ``deadline``, or the frames
            could not be ranked.
        VersionGoneError: The read names a version that a table does not hold any more.
    """
    target = resolve_target(handle, spec.table)
    where = build_where_clause(
        schema=target.row_ds.schema,
        filters=filters or {},
        filterable=target.filterable,
        topic_columns=target.topic_columns,
        raw=spec.where,
    )
    browses = not spec.q and not spec.q_vec and image_bytes is None
    if not browses and (why := target.lost_modes.get(spec.mode)) is not None:
        raise ValidationError(f"this dataset cannot be searched this way: {why}")
    ranking = {} if browses else _ranking_filtered(target, spec)
    with mistakes_refused(target.row_ds, where, written=spec.where, prefilter=spec.prefilter, ranking=ranking):
        if browses:
            payload = {name: as_it_is(name) for name in target.payload_columns}
            hits = read_found(target.row_ds, payload, shortened(), filter=where, limit=spec.n).drop_columns([ROW_ID]) if where else pa.table({})
        else:
            text_vec, image_vec = _embedded(target, spec, image_bytes, get_embedder, deadline)
            hits = _dispatch(
                SearchContext(
                    target=target,
                    get_reranker=get_reranker,
                    spec=spec,
                    where=where,
                    rerank_query=" ".join(p for p in (spec.q, spec.q_vec) if p),
                    deadline=deadline,
                    text_vec=text_vec,
                    image_vec=image_vec,
                )
            )
    return postprocess_hits(hits, target)
