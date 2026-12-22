"""A table's rows nearest a vector: one nearest-neighbour query over one vector column, which search's legs and "more
like this", the annotator's "find similar" and the viewer's neighbours of an item all ask through; and which vectors a
dataset's items are compared in to find the ones like another (:func:`similarity_binding`).

A search that fails on the CALLER'S query raises a domain :class:`ValidationError` (HTTP 400, stable message) with the
real Lance error logged, never interpolated; anything else (an unreachable store, an expired credential, a corrupt
manifest) propagates untouched, so an outage is answered as a 500 rather than as the caller's fault
(:mod:`workbench.lancekit.query_errors`).
"""

from __future__ import annotations

import logging
from collections.abc import Iterable, Mapping
from typing import Any

import lance
import numpy as np
import pyarrow as pa

from workbench.exceptions import ValidationError
from workbench.lancekit import read_summary
from workbench.lancekit.descriptor import Declared, EmbeddingBinding
from workbench.lancekit.introspect import TableInfo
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
    metric: str = "cosine",
    scan: Mapping[str, Any] | None = None,
) -> pa.Table:
    """The ``n`` rows of ``table`` nearest ``vec`` in ``column`` by ``metric``, each with ``payload_columns`` and its
    ``_distance``, as the Arrow Lance answers. ``table`` is a lancedb table, or a Lance dataset for a service that holds
    no lancedb session, read with the scanner's own ``scan`` options.

    An index ranks by the metric it was built with alone: asked for another, Lance logs it and reads every vector instead
    (measured on pylance 15.0.0), so a caller with no other leg to agree with asks by the index's own
    (`workbench.lancekit.introspect.IndexInfo.metric`).

    Returns a table with no rows (and no columns) when there is no vector or the column does not exist (a stale
    descriptor, or a leg the pipeline hasn't built), so fusion modes degrade to the other rankings instead of erroring; a
    caller with no other leg checks the column itself. ``vector_column_name`` is always explicit: multi-vector tables make
    Lance's auto-pick ambiguous.
    """
    if vec is None or column not in table.schema.names:
        return pa.table({})
    try:
        if isinstance(table, lance.LanceDataset):
            return read_summary.scan(
                table,
                columns=[*payload_columns, "_distance"],
                nearest={
                    "column": column,
                    "q": np.asarray(list(vec), dtype=np.float32),
                    "k": n,
                    "metric": metric,
                    "minimum_nprobes": VECTOR_NPROBES,
                    "maximum_nprobes": VECTOR_MAX_NPROBES or None,
                    "refine_factor": VECTOR_REFINE_FACTOR,
                },
                filter=where or None,
                prefilter=prefilter,
                **(scan or {}),
            )
        qb = (
            table.search([float(x) for x in vec], vector_column_name=column)
            .distance_type(metric)
            .minimum_nprobes(VECTOR_NPROBES)
            .maximum_nprobes(VECTOR_MAX_NPROBES)
            .refine_factor(VECTOR_REFINE_FACTOR)
            .select([*payload_columns, "_distance"])
            .limit(n)
        )
        if where:
            qb = qb.where(where, prefilter=prefilter)
        # A lancedb query tells nobody what it read (`workbench.lancekit.read_summary`).
        read_summary.unmeasured()
        read_summary.columns_read(payload_columns)
        return qb.to_arrow()
    except Exception as e:
        if not is_caller_input_error(e):
            # An outage, an expired credential, a corrupt manifest: NOT the caller's doing, so it
            # must reach the global handler as the 500 it is.
            raise
        logger.warning("vector search failed", exc_info=True)
        raise ValidationError("vector search failed") from e


def similarity_binding(declared: Declared, tables: Mapping[str, TableInfo]) -> EmbeddingBinding | None:
    """The vectors a dataset's items are compared in to find the ones like another: its search's first vector binding,
    else its `sampling.embeddings`, where their table holds every key field but the doc key (which another table may
    name beside them). None where it declares neither.

    A dataset declaring both answers by the search binding, the space it declares for finding rows by likeness, so every
    list of an item's neighbours is the one the dataset's own similar search finds."""
    first = next(iter(declared.search.vectors.values()), None) if declared.search else None
    binding = (
        EmbeddingBinding(table=first.table, column=first.column, model=first.model) if first else (declared.sampling.embeddings if declared.sampling else None)
    )
    info = tables.get(binding.table) if binding else None
    identity = declared.identity
    if binding is None or info is None or any(info.column(f) is None for f in identity.key_fields if f != identity.doc_key):
        return None
    return binding


def no_vectors(dataset: str) -> str:
    """Why no item of ``dataset`` can be found like another."""
    return f"{dataset} declares no embeddings (no vector binding of its search, no sampling.embeddings), so no item of it can be found like another"


__all__ = ["VECTOR_MAX_NPROBES", "VECTOR_NPROBES", "VECTOR_REFINE_FACTOR", "no_vectors", "similarity_binding", "vector_search"]
