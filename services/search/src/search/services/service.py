"""Run one search over one dataset: embed the query, rank by the mode it names, and complete the hits.

``fts``, ``hybrid`` and ``all`` are refused where the dataset lacks what they rank by, and so is any mode it was described
with that its tables cannot rank by. Any other mode finds nothing.
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from typing import TYPE_CHECKING, Any

import httpx
import pyarrow as pa
from lance.query import MatchQuery, PhraseQuery
from pydantic import BaseModel, ConfigDict

from search.services.encoders.base import Deadline
from search.services.encoders.image import image_to_data_url
from search.services.encoders.reranker import VLLMReranker
from search.services.filters import where_both_hold
from search.services.frames import frame_fts_search, frame_search
from search.services.fuse import reciprocal_rank_fusion
from search.services.hybrid import fused_by_rank, fused_by_weight
from search.services.keyword import keyword_search
from search.services.postprocess import postprocess_hits
from search.services.rerank import rerank_by_text
from search.services.spec import SearchMode, SearchSpec
from search.services.target import SearchTarget, resolve_target
from workbench.build_slots import BuildSlots
from workbench.exceptions import ServiceUnavailableError, ValidationError
from workbench.lancekit.nearest import vector_search
from workbench.lancekit.row_filters import RowFilter, where_of
from workbench.lancekit.scans import SCAN_OPTIONS, in_scan_slot, judged
from workbench.lancekit.timed_reads import SLOW_FILTER, SLOW_STORE, TimedRead
from workbench.lancekit.words import words_query


if TYPE_CHECKING:
    import numpy as np

    from search.services.encoders.embedding import EmbeddingClient
    from workbench.lancekit.descriptor import FtsBinding, VectorBinding
    from workbench.lancekit.registry import DatasetHandle

logger = logging.getLogger(__name__)

__all__ = ["SearchContext", "plan_search", "run_search"]


class SearchContext(BaseModel):
    """What each mode ranks with, resolved once for the search."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    target: SearchTarget
    spec: SearchSpec
    filters: tuple[RowFilter, ...]
    #: The filters over the row table, ``None`` for none.
    where: str | None
    #: What the cross-encoder scores hits against: ``q`` and ``q_vec`` together.
    rerank_query: str
    #: By when the search's calls to the model servers must all have answered.
    deadline: Deadline
    text_vec: Any | None = None
    image_vec: Any | None = None
    #: Ends a filtered search nobody waits for any more, asked before each of its rankings.
    check: Callable[[], None] = lambda: None

    @property
    def scan(self) -> dict[str, Any] | None:
        """The scanner's options of a filtered ranking, which bound what it holds."""
        return SCAN_OPTIONS if self.where else None


class _Ranked(BaseModel):
    """What a mode ranked, before anything is asked of the reranker."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    hits: pa.Table
    #: Whether a search that asks for it has these reranked by their text.
    by_text: bool = True


def _reranked(ctx: SearchContext, hits: pa.Table, get_reranker: Callable[[], VLLMReranker]) -> pa.Table:
    """``hits``, their head reranked.

    Raises:
        ServiceUnavailableError: The reranker did not answer, or answered an error.
    """
    try:
        return rerank_by_text(
            get_reranker,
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
    ctx.check()
    target = ctx.target
    if binding.table == target.row_table_name:
        return vector_search(
            target.row_ds,
            vec,
            binding.column,
            payload_columns=target.payload_columns,
            n=n,
            where=ctx.where,
            scan=ctx.scan,
        )
    return frame_search(
        target.datasets[binding.table],
        target,
        vec,
        column=binding.column,
        n=n,
        where=ctx.where,
        scan=ctx.scan,
        scope_where=where_both_hold(target.datasets[binding.table].schema, ctx.filters),
    )


def _keyword_query(ctx: SearchContext, column: str) -> MatchQuery | PhraseQuery:
    """The search's words as a phrase, or with the misspellings ``fuzziness`` allows.

    Raises:
        ValidationError: A phrase is asked of a text index that keeps no word positions to find one by.
    """
    info = ctx.target.row_info
    return words_query(ctx.spec.q, info, column, phrase=ctx.spec.phrase, fuzziness=ctx.spec.fuzziness)


def _keyword_leg(ctx: SearchContext, fts: FtsBinding, *, n: int) -> pa.Table:
    """The best ``n`` rows by keyword."""
    ctx.check()
    return keyword_search(
        ctx.target.row_ds,
        _keyword_query(ctx, fts.column),
        payload_columns=ctx.target.payload_columns,
        n=n,
        where=ctx.where,
        scan=ctx.scan,
    )


def _search_fts(ctx: SearchContext) -> _Ranked:
    """Rank rows by keyword."""
    return _Ranked(hits=_keyword_leg(ctx, _fts_binding(ctx.target), n=ctx.spec.n))


def _search_vector_mode(ctx: SearchContext) -> _Ranked:
    """Rank by the vector space the mode names, or find nothing where the query cannot search it.

    Hits of a picture space keep the order of their likeness and are never reranked by text.
    """
    binding = ctx.target.binding(ctx.spec.mode)
    vec = _query_vec(ctx, binding) if binding is not None else None
    if binding is None or vec is None:
        return _Ranked(hits=pa.table({}))
    return _Ranked(hits=_vector_leg(ctx, binding, vec, n=ctx.spec.n), by_text=binding.query_encoder != "image")


def _search_vector_fts_mode(ctx: SearchContext) -> _Ranked:
    """Rank a vector space's captions by keyword, for a mode named ``<key>_fts``."""
    key = ctx.spec.mode[: -len("_fts")]
    binding = ctx.target.binding(key)
    if binding is None or not binding.caption_source:
        return _Ranked(hits=pa.table({}))
    hits = frame_fts_search(
        ctx.target.datasets[binding.table],
        ctx.target,
        ctx.spec.q,
        column=binding.caption_source,
        n=ctx.spec.n,
        where=ctx.where,
        scan=ctx.scan,
        scope_where=where_both_hold(ctx.target.datasets[binding.table].schema, ctx.filters),
    )
    return _Ranked(hits=hits)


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


def _search_hybrid(ctx: SearchContext) -> _Ranked:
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
    leg: dict[str, Any] = {"payload_columns": target.payload_columns, "n": spec.n, "where": ctx.where, "scan": ctx.scan}
    # By the distance the column's index was built for, since no other ranking of this space is compared with it.
    nearest = vector_search(target.row_ds, ctx.text_vec, binding.column, metric=None, with_row_id=True, **leg)
    ctx.check()
    keyword = keyword_search(target.row_ds, query, with_row_id=True, **leg)
    fused = fused_by_rank(nearest, keyword, n=spec.n) if spec.weight is None else fused_by_weight(nearest, keyword, weight=spec.weight, n=spec.n)
    return _Ranked(hits=fused)


def _search_all(ctx: SearchContext) -> _Ranked:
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
    return _Ranked(hits=reciprocal_rank_fusion(rankings, key_fields=target.key_fields))


#: Every mode that is not named after a vector space.
_COMPOSITE_HANDLERS: dict[str, Callable[[SearchContext], _Ranked]] = {
    SearchMode.FTS.value: _search_fts,
    SearchMode.HYBRID.value: _search_hybrid,
    SearchMode.ALL.value: _search_all,
}


def _dispatch(ctx: SearchContext) -> _Ranked:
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


def _require_filters_within_bounds(handle: DatasetHandle, target: SearchTarget, filters: tuple[RowFilter, ...]) -> None:
    """Judge the filters on each table they narrow (`workbench.lancekit.scans.judged`): the row table, which every way of
    searching reads them on, and each other a search may rank that holds their columns.

    Raises:
        ValidationError: They read or hold more than their bounds.
    """
    for name, table in target.datasets.items():
        if name == target.row_table_name or where_both_hold(table.schema, filters):
            judged(table, handle.descriptor.tables[name], filters)


def plan_search(
    handle: DatasetHandle,
    *,
    get_embedder: Callable[[], EmbeddingClient],
    spec: SearchSpec,
    filters: tuple[RowFilter, ...] = (),
    image_bytes: bytes | None,
    deadline: Deadline,
    timed: TimedRead,
) -> SearchContext | None:
    """One search of one dataset, its tables opened, its filters judged and its query embedded; ``None`` for a request with
    neither text nor a picture, which ranks nothing: the rows its filters admit are the viewer's to list (``GET /api/rows``).

    Raises:
        ValidationError: The dataset cannot answer the search, the person's picture is wrong, or the filters are more to
            read than a filter may.
        UnprocessableError: A filter names no column of the searched table, or an operator or a value its column does not take.
        ServiceUnavailableError: The embedding server did not answer within ``deadline``, or the tables within the read's time.
        VersionGoneError: The read names a version that a table does not hold any more.
        BuildsBusy: Every slot of ``timed`` is taken.
    """
    ranks = bool(spec.q or spec.q_vec or image_bytes is not None)

    def judged_target() -> tuple[SearchTarget, str | None]:
        target = resolve_target(handle, spec.table)
        where = where_of(target.row_ds.schema, filters) or None
        if ranks and (why := target.lost_modes.get(spec.mode)) is not None:
            raise ValidationError(f"this dataset cannot be searched this way: {why}")
        if ranks and where:
            _require_filters_within_bounds(handle, target, filters)
        return target, where

    target, where = timed.within(judged_target, helps=SLOW_FILTER if filters else SLOW_STORE)
    if not ranks:
        return None
    with timed.apart():
        text_vec, image_vec = _embedded(target, spec, image_bytes, get_embedder, deadline)
    return SearchContext(
        target=target,
        spec=spec,
        filters=filters,
        where=where,
        rerank_query=" ".join(p for p in (spec.q, spec.q_vec) if p),
        deadline=deadline,
        text_vec=text_vec,
        image_vec=image_vec,
    )


def run_search(
    ctx: SearchContext | None, *, get_reranker: Callable[[], VLLMReranker], slots: BuildSlots, timed: TimedRead, stop: threading.Event | None
) -> pa.Table:
    """The hits of the search ``ctx`` plans, as `postprocess_hits` completes them. A filtered one ranks in one of ``slots``,
    until its deadline or until ``stop`` is set (`workbench.lancekit.scans.in_scan_slot`), and gives it back before the
    reranker is asked. Whatever it reads is of the one read ``timed``, and one step of it
    unless the reranker is asked between the ranking and what completes its hits.

    Raises:
        ValidationError: The dataset cannot answer the search.
        BuildsBusy: Every slot it may rank in is taken.
        CallerGone: ``stop`` was set.
        ServiceUnavailableError: The reranker did not answer by the search's deadline, or what it reads ran past its own.
    """
    if ctx is None:
        return pa.table({})

    def ranked() -> _Ranked:
        if not ctx.where:
            return _dispatch(ctx)
        return in_scan_slot(slots, stop, lambda check: _dispatch(ctx.model_copy(update={"check": check})), doing="this filtered search")

    def completed(hits: pa.Table) -> pa.Table:
        # A table with no columns has as many rows as it is sliced to (pyarrow 25.0.0), and no ranking may find a hit.
        return postprocess_hits(hits.slice(0, ctx.spec.n) if hits.num_rows else hits, ctx.target)

    helps = SLOW_FILTER if ctx.where else SLOW_STORE
    if not ctx.spec.rerank:
        return timed.within(lambda: completed(ranked().hits), helps=helps)
    found = timed.within(ranked, helps=helps)
    with timed.apart():
        hits = _reranked(ctx, found.hits, get_reranker) if found.by_text else found.hits
    return timed.within(lambda: completed(hits))
