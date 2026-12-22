"""Frame → row-table join family: vector + FTS search over a frame table.

Keyed on the descriptor's identity fields: ranks the frame table (by an image/caption vector, or BM25 over the
caption text), dedups to one best frame per row key, then fetches the matching
row-table payload rows and re-orders them to the frame ranking. Backs visual /
scene / scene_fts search and the frame legs of ``all``. A join that fails on the CALLER'S predicate
raises a domain :class:`ValidationError` (real error logged, never interpolated) while an estate fault
propagates as a 500 (:mod:`workbench.lancekit.query_errors`), and a ranker that cannot run
raises :class:`ServiceUnavailableError` rather than degrading to no hits — see
:func:`_ranked_or_fallback`. Genuine ABSENCE (no frames extracted, no caption column) is answered
with no hits by each function's own guard, before any ranking is attempted.
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

import pyarrow as pa
import pyarrow.compute as pc
from lancedb.query import MatchQuery

from workbench.arrow_answers import compute, key_of
from workbench.exceptions import ServiceUnavailableError, ValidationError
from workbench.lancekit.nearest import VECTOR_MAX_NPROBES, VECTOR_NPROBES, VECTOR_REFINE_FACTOR
from workbench.lancekit.predicate import eq
from workbench.lancekit.query_errors import is_caller_input_error
from workbench.lancekit.read_summary import scan, unmeasured


#: Cap on OR-of-ANDs composite-key clauses in the frame→row join — Lance's
#: planner errors well past this (the known ~500-800 key-OR ceiling).
_MAX_JOIN_KEYS = 300

if TYPE_CHECKING:
    from collections.abc import Callable

    from search.services.target import SearchTarget

logger = logging.getLogger(__name__)


def _ranked_or_fallback(rank: Callable[..., pa.Table], *, scoped: bool) -> pa.Table:
    """Run ``rank(scoped=True)``; if the scope prefilter references a column the
    frame table lacks (a metadata filter, which stays on the row-table join),
    retry unscoped. A failing UNSCOPED rank is an OUTAGE and is raised.

    A missing index is not a reason to answer ``[]``: measured against lancedb, an FTS query with no FTS index does
    NOT raise (flat scan), and a vector search with no ANN index does NOT raise (flat search, rows returned). Absence
    never reaches this function at all — the callers' guard
    (``vec is None or frame_tbl is None or column not in frame_tbl.schema.names``) has already answered ``[]`` for it.
    So what an unscoped rank raises is a genuine failure — a store outage, a timeout, a malformed query — and an
    empty 200 would say "this corpus has nothing to show you", a different claim from "search is down".

    The scoped→unscoped retry stays, because THAT case is real and verified: a prefilter naming a
    non-frame column raises ``Invalid user input: Schema error: No field named ...``, and retrying
    unscoped is the documented recovery.
    """
    if scoped:
        try:
            return rank(scoped=True)
        except Exception:
            logger.info("scoped rank failed; retrying unscoped (the prefilter names a non-frame column)", exc_info=True)
    try:
        return rank(scoped=False)
    except Exception as exc:
        raise ServiceUnavailableError(f"the frame ranker is unavailable, so no ranking could be produced: {exc}") from exc


def frame_search(
    frame_tbl: Any,
    target: SearchTarget,
    vec: Any,
    *,
    column: str,
    n: int,
    where: str | None,
    scope_where: str | None = None,
) -> pa.Table:
    """Rank the frame table by a vector ``column``, then fetch the matching
    row-table rows (where the hit payload lives) and re-order to match.

    Backs both visual search (image similarity) and scene search (the caption's
    text vector); the join back to the row table is identical, only the ranked
    column differs.

    ``scope_where`` is an upstream result scope (row keys) pushed down as a
    *prefilter* so a refine ranks WITHIN the scope instead of post-filtering the
    global top-n (which returned ~0). It only references columns the frame
    table has; a non-frame predicate (e.g. a metadata filter, which stays on
    the row-table join via ``where``) falls back to an unscoped rank.

    Returns no hits when frames haven't been extracted/embedded yet — the frame
    pipeline is optional, so visual/scene/all search degrades to empty rather
    than erroring.
    """
    if vec is None or frame_tbl is None or column not in frame_tbl.schema.names:
        return pa.table({})

    def rank(*, scoped: bool) -> pa.Table:
        qb = (
            frame_tbl.search(vec.tolist(), vector_column_name=column)
            .distance_type("cosine")
            .minimum_nprobes(VECTOR_NPROBES)
            .maximum_nprobes(VECTOR_MAX_NPROBES)
            .refine_factor(VECTOR_REFINE_FACTOR)
            .select([*target.key_fields, "_distance"])
            .limit(n)
        )
        if scoped and scope_where:
            qb = qb.where(scope_where, prefilter=True)
        unmeasured()  # A lancedb query tells nobody what it read.
        return qb.to_arrow()

    ranked = _ranked_or_fallback(rank, scoped=bool(scope_where))
    return frames_to_row_hits(target, ranked, where)


def frame_fts_search(
    frame_tbl: Any,
    target: SearchTarget,
    query: str,
    *,
    column: str,
    n: int,
    where: str | None,
    scope_where: str | None = None,
) -> pa.Table:
    """BM25 keyword search over the frame table's caption column, joined back.

    The keyword counterpart to scene-vector search: same frame→row join as
    :func:`frame_search`, only the ranking is BM25 instead of cosine.
    ``scope_where`` prefilters to an upstream scope (see :func:`frame_search`).
    Returns no hits when the corpus declares no caption column — the guard below, not an ``except``.
    A MISSING FTS INDEX IS NOT THAT CASE: measured against lancedb, an FTS query with no index does
    not raise, it flat-scans, so a ranker failure is raised rather than read as "no hits".
    """
    if not query or frame_tbl is None or column not in frame_tbl.schema.names:
        return pa.table({})

    def rank(*, scoped: bool) -> pa.Table:
        qb = frame_tbl.search(MatchQuery(query, column), query_type="fts").select([*target.key_fields, "_score"]).limit(n)
        if scoped and scope_where:
            qb = qb.where(scope_where, prefilter=True)
        unmeasured()  # A lancedb query tells nobody what it read.
        return qb.to_arrow()

    ranked = _ranked_or_fallback(rank, scoped=bool(scope_where))
    return frames_to_row_hits(target, ranked, where)


def frames_to_row_hits(target: SearchTarget, ranked: pa.Table, where: str | None) -> pa.Table:
    """Dedup ranked frame rows to one best frame per row key (ranking is
    best-first, so the first occurrence wins), then fetch the matching row-table
    payload rows in one scan and re-order them to the frame ranking, each with the
    ranking signal of its best frame.

    Shared by vector (visual/scene) and FTS (scene keyword) frame search — only
    the upstream ranking differs, the join is identical.
    """
    if ranked.num_rows == 0:
        return pa.table({})
    keys = key_of(ranked, target.key_fields)
    indexed = pa.table({"k": keys, "i": pa.array(range(ranked.num_rows), pa.int64())})
    firsts = indexed.group_by("k", use_threads=False).aggregate([("i", "min")]).column("i_min")
    # The composite-key OR join builds one clause per distinct key; Lance's
    # planner degrades / errors on very large OR-of-ANDs filters (crashes past
    # ~500-800 clauses — the known key-OR ceiling). Cap the join to the
    # best-ranked keys so a legal high-n mode=all search returns its top hits
    # instead of 400ing.
    best = ranked.take(firsts.take(compute("sort_indices", firsts))).slice(0, _MAX_JOIN_KEYS)
    # Carry each row's frame ranking signal (`_distance` for vector search, `_score` for caption FTS) from the best
    # (first) ranked frame, so the hit keeps a score after the join below — the results table / `relevanceOf` reads it.
    # The key values become the join's SQL literals: they leave Arrow only to be written into the filter.
    key_rows = best.select(list(target.key_fields)).to_pylist()
    key_filter = " OR ".join("(" + " AND ".join(eq(field, row[field]) for field in target.key_fields) + ")" for row in key_rows)
    # A pure metadata filter (no vector/FTS query) must go through the Lance dataset's filter scan — a no-query
    # `table.search().where(...)` returns nothing.
    full_filter = f"({key_filter})" + (f" AND ({where})" if where else "")
    try:
        rows = scan(target.row_ds, columns=target.payload_columns, filter=full_filter)
    except Exception as e:
        if not is_caller_input_error(e):
            raise
        logger.warning("frame search join failed", exc_info=True)
        raise ValidationError("frame search join failed") from e
    # Each best frame's row, in the frame ranking; a frame whose row the join did not return (filtered out) is dropped.
    at = compute("index_in", key_of(best, target.key_fields), options=pc.SetLookupOptions(value_set=key_of(rows, target.key_fields).combine_chunks()))
    present = compute("is_valid", at)
    hits = rows.take(at.filter(present))
    for score in ("_distance", "_score"):
        if score in best.column_names:
            hits = hits.append_column(best.schema.field(score), best.column(score).filter(present))
    return hits
