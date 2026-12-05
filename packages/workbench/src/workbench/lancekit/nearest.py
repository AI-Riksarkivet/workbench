"""A table's rows nearest a vector: one cosine nearest-neighbour query over one vector column, which search's legs and
"more like this" and the annotator's "find similar" all ask through.

A search that fails on the CALLER'S query raises a domain :class:`ValidationError` (HTTP 400, stable message) with the
real Lance error logged, never interpolated; anything else (an unreachable store, an expired credential, a corrupt
manifest) propagates untouched, so an outage is answered as a 500 rather than as the caller's fault
(:mod:`workbench.lancekit.query_errors`).
"""

from __future__ import annotations

import logging
from collections.abc import Iterable
from typing import Any

import pyarrow as pa

from workbench.exceptions import ValidationError
from workbench.lancekit.query_errors import is_caller_input_error


logger = logging.getLogger(__name__)


# IVF_PQ recall knobs. Lance's default probes too few partitions for good recall;
# ~√(num_partitions) partitions plus a refine pass that re-scores the top
# candidates with full-precision vectors restores it at a small latency cost
# (see docs/INVESTIGATION.md §A3). Ignored when the column has no IVF index.
VECTOR_NPROBES = 20
# Adaptive probing: scan VECTOR_NPROBES partitions, extending toward all of them
# only when a *selective* prefilter leaves the first pass short of `limit`. Pinning
# nprobes (min == max) instead makes a selective scope silently drop rows — the
# index probes too few partitions to contain them (measured: a 20-chunk scope returned 1/20
# with pinned nprobes). 0 = uncapped, cheap here (~35 IVF partitions at 145k rows → worst
# case a full-index scan of a few ms); cap it if the corpus grows ~100x.
VECTOR_MAX_NPROBES = 0
VECTOR_REFINE_FACTOR = 3


def vector_search(
    table: Any,
    vec: Iterable[float] | None,
    column: str,
    *,
    payload_columns: list[str],
    n: int,
    where: str | None,
    prefilter: bool = True,
) -> pa.Table:
    """The ``n`` rows of ``table`` (a lancedb table) nearest ``vec`` in ``column`` by cosine distance, each with
    ``payload_columns`` and its ``_distance``, as the Arrow Lance answers.

    Returns a table with no rows (and no columns) when there is no vector or the column does not exist (a stale
    descriptor, or a leg the pipeline hasn't built), so fusion modes degrade to the other rankings instead of erroring; a
    caller with no other leg checks the column itself. ``vector_column_name`` is always explicit: multi-vector tables make
    Lance's auto-pick ambiguous.
    """
    if vec is None or column not in table.schema.names:
        return pa.table({})
    try:
        qb = (
            table.search([float(x) for x in vec], vector_column_name=column)
            .distance_type("cosine")
            .minimum_nprobes(VECTOR_NPROBES)
            .maximum_nprobes(VECTOR_MAX_NPROBES)
            .refine_factor(VECTOR_REFINE_FACTOR)
            .select([*payload_columns, "_distance"])
            .limit(n)
        )
        if where:
            qb = qb.where(where, prefilter=prefilter)
        return qb.to_arrow()
    except Exception as e:
        if not is_caller_input_error(e):
            # An outage, an expired credential, a corrupt manifest: NOT the caller's doing, so it
            # must reach the global handler as the 500 it is.
            raise
        logger.warning("vector search failed", exc_info=True)
        raise ValidationError("vector search failed") from e


__all__ = ["VECTOR_MAX_NPROBES", "VECTOR_NPROBES", "VECTOR_REFINE_FACTOR", "vector_search"]
