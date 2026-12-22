"""Search a table of frames, and answer the row each frame belongs to."""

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


#: The most rows a ranking of frames answers, the best kept. A leg of an ``all`` search ranks up to 600 frames.
_MAX_JOIN_KEYS = 300

if TYPE_CHECKING:
    from collections.abc import Callable

    import numpy as np

    from search.services.target import SearchTarget

logger = logging.getLogger(__name__)


def _ranked_or_fallback(rank: Callable[..., pa.Table], *, scoped: bool) -> pa.Table:
    """What ``rank`` answers within its scope, or without it where the scoped ranking fails.

    A scope may name a column the frame table lacks. The join to the row table applies it all the same.

    Raises:
        ServiceUnavailableError: The unscoped ranking failed. A missing index is no such failure: lancedb then reads every
            row (measured on 0.42.1).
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
    vec: np.ndarray | None,
    *,
    column: str,
    n: int,
    where: str | None,
    scope_where: str | None = None,
) -> pa.Table:
    """The rows whose frames are nearest ``vec`` in ``column``, best first, each with its best frame's ``_distance``.

    ``scope_where`` narrows the frames that are ranked, and ``where`` the rows they are joined to. A dataset may have no
    frames, so there are no hits where the table or its column is missing, as where there is no vector.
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
    """The rows whose frames match ``query`` by keyword in ``column``, best first, each with its best frame's ``_score``.

    Its filters and its empty answers are those of :func:`frame_search`.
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
    """The row each of the ``ranked`` frames belongs to, once, in the order and with the score of its best frame.

    A row that ``where`` leaves out is dropped, and so are the rows past the best `_MAX_JOIN_KEYS`.

    Raises:
        ValidationError: Lance refuses the filter as the caller's mistake.
    """
    if ranked.num_rows == 0:
        return pa.table({})
    keys = key_of(ranked, target.key_fields)
    indexed = pa.table({"k": keys, "i": pa.array(range(ranked.num_rows), pa.int64())})
    firsts = indexed.group_by("k", use_threads=False).aggregate([("i", "min")]).column("i_min")
    best = ranked.take(firsts.take(compute("sort_indices", firsts))).slice(0, _MAX_JOIN_KEYS)
    key_rows = best.select(list(target.key_fields)).to_pylist()
    key_filter = " OR ".join("(" + " AND ".join(eq(field, row[field]) for field in target.key_fields) + ")" for row in key_rows)
    full_filter = f"({key_filter})" + (f" AND ({where})" if where else "")
    try:
        rows = scan(target.row_ds, columns=target.payload_columns, filter=full_filter)
    except Exception as e:
        if not is_caller_input_error(e):
            raise
        logger.warning("frame search join failed", exc_info=True)
        raise ValidationError("frame search join failed") from e
    # The row of each best frame, in the frames' order, without those the filter left out.
    at = compute("index_in", key_of(best, target.key_fields), options=pc.SetLookupOptions(value_set=key_of(rows, target.key_fields).combine_chunks()))
    present = compute("is_valid", at)
    hits = rows.take(at.filter(present))
    for score in ("_distance", "_score"):
        if score in best.column_names:
            hits = hits.append_column(best.schema.field(score), best.column(score).filter(present))
    return hits
