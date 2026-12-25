"""One ranking of a table's rows made of two over the same rows: by their words and by their nearness to a vector.

Each leg names its rows by Lance's ``_rowid``, best first, with its ``_score`` or its ``_distance``. A hit's row is the one
of the vector leg where both hold it, equal scores keep the order the hits were found in, the vector leg's first, and the
fused score alone is answered: the legs' own cannot be compared across hits that one of them lacks.
"""

from __future__ import annotations

from typing import Final

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc

from search.services.fuse import DEFAULT_K
from workbench.arrow_answers import compute


#: The column of the fused score.
RELEVANCE: Final = "_relevance_score"

_ROW_ID: Final = "_rowid"


def fused_by_rank(nearest: pa.Table, keyword: pa.Table, *, n: int) -> pa.Table:
    """The best ``n`` rows by the sum of ``1 / (k + rank)`` over the legs that found them."""
    legs = [leg.column(_ROW_ID).to_numpy() for leg in (nearest, keyword)]
    parts = np.concatenate([1.0 / (np.arange(1, len(ids) + 1) + DEFAULT_K) for ids in legs])
    return _fused(nearest, keyword, parts, n)


def fused_by_weight(nearest: pa.Table, keyword: pa.Table, *, weight: float, n: int) -> pa.Table:
    """The best ``n`` rows by ``weight`` of their nearness and the rest of their keyword score, each leg's put between 0 and
    1 over what it found. A row that one leg did not find has nothing of that leg's part.

    Where only one leg found anything, its own scores stand, unweighted.
    """
    near = 1.0 - _between_0_and_1(nearest.column("_distance"), equal=0.0)
    words = _between_0_and_1(keyword.column("_score"), equal=1.0)
    if nearest.num_rows and keyword.num_rows:
        near, words = weight * near, (1.0 - weight) * words
    return _fused(nearest, keyword, np.concatenate([near, words]), n)


def _between_0_and_1(scores: pa.ChunkedArray, *, equal: float) -> np.ndarray:
    """``scores`` over their range, each ``equal`` where they are all the same. Worked out in the 32 bits Lance ranks in, so
    that two hits as good stay as good."""
    held = scores.to_numpy()
    if not len(held):
        return held.astype(np.float64)
    low, high = held.min(), held.max()
    return (np.full_like(held, equal) if low == high else (held - low) / (high - low)).astype(np.float64)


def _fused(nearest: pa.Table, keyword: pa.Table, parts: np.ndarray, n: int) -> pa.Table:
    """The rows of both legs, once each, by the sum of their ``parts``, one for each row of ``nearest`` and then of
    ``keyword``."""
    rows = pa.concat_tables([leg.drop_columns([c for c in ("_distance", "_score") if c in leg.column_names]) for leg in (nearest, keyword)])
    ids = rows.column(_ROW_ID).to_numpy()
    _, first, of = np.unique(ids, return_index=True, return_inverse=True)
    scores = pa.array(np.bincount(of, weights=parts, minlength=len(first)), pa.float32())
    # By the first place each row was found in, then a stable sort by score.
    found = np.argsort(first)
    best = compute("array_sort_indices", scores.take(pa.array(found)), options=pc.ArraySortOptions("descending")).slice(0, n)
    chosen = pa.array(found).take(best)
    return rows.take(pa.array(first).take(chosen)).drop_columns([_ROW_ID]).append_column(pa.field(RELEVANCE, pa.float32()), scores.take(chosen))
