"""A table's rows nearest a vector: one nearest-neighbour query over one vector column, which search's legs, the
annotator's "find similar" and the viewer's neighbours of an item all ask through; and which vectors a dataset's items
are compared in to find the ones like another (:func:`similarity_binding`).

A query that fails raises what Lance raised.
"""

from __future__ import annotations

import math
from collections.abc import Iterable, Mapping
from typing import Any, Final

import lance
import numpy as np
import pyarrow as pa

from workbench.lancekit import read_summary
from workbench.lancekit.descriptor import Declared, EmbeddingBinding
from workbench.lancekit.introspect import TableInfo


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

#: The distances that compare two vectors' directions, which one of zeros has not.
_OF_DIRECTIONS: Final = frozenset({"cosine", "dot"})


class NothingToCompare(Exception):
    """A dataset declares no vectors to compare its items in, or an item holds none that others can be compared with: a
    state of the dataset, which an answer says beside its empty list, not a refused request."""


def compared_by(vector: object, holder: str, column: str, *, metric: str = "cosine") -> list[float]:
    """``vector``, what ``holder`` holds in the vector column ``column`` as Python reads it, as what rows are ranked by
    their nearness to.

    Raises:
        NothingToCompare: ``holder`` holds none, one with a value that is no number (Lance refuses to rank by it, or ranks
            nothing), or one of zeros where ``metric`` compares directions: by cosine every distance to it is none, and by dot product
            every row is as near.
    """
    if not isinstance(vector, list) or not vector:
        raise NothingToCompare(f"{holder} holds no vector in {column} to compare by")
    numbers = [float(value) if isinstance(value, int | float) else math.nan for value in vector]
    if not all(math.isfinite(number) for number in numbers):
        raise NothingToCompare(f"{holder} holds a vector in {column} with a value that is no number")
    if metric in _OF_DIRECTIONS and not any(numbers):
        raise NothingToCompare(f"{holder} holds a vector of zeros in {column}, which has no direction to compare by")
    return numbers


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
    read_summary.columns_read(payload_columns)
    return read_summary.read_apart("search", table, qb.to_arrow)


def similarity_binding(declared: Declared, tables: Mapping[str, TableInfo]) -> EmbeddingBinding | None:
    """The vectors a dataset's items are compared in to find the ones like another: its search's first vector binding,
    else its `sampling.embeddings`, where their table names its rows by the item's key (`keys.item_filter`). None where it
    declares neither.

    A dataset declaring both answers by the search binding, the space it declares for finding rows by likeness, so the
    viewer's list of an item's neighbours and the annotator's are one."""
    first = next(iter(declared.search.vectors.values()), None) if declared.search else None
    binding = (
        EmbeddingBinding(table=first.table, column=first.column, model=first.model) if first else (declared.sampling.embeddings if declared.sampling else None)
    )
    info = tables.get(binding.table) if binding else None
    if binding is None or info is None or any(info.column(f) is None for f in declared.identity.key_fields):
        return None
    return binding


def no_vectors(dataset: str) -> str:
    """Why no item of ``dataset`` can be found like another."""
    return f"{dataset} declares no embeddings (no vector binding of its search, no sampling.embeddings), so no item of it can be found like another"


__all__ = [
    "VECTOR_MAX_NPROBES",
    "VECTOR_NPROBES",
    "VECTOR_REFINE_FACTOR",
    "NothingToCompare",
    "compared_by",
    "no_vectors",
    "similarity_binding",
    "vector_search",
]
