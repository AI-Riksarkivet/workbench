"""Cross-encoder head rerank: re-score the top ``rerank_n`` hits, keep the tail.

The scored text column is the descriptor's ``display.body``. Pure: no Lance, no
exceptions. The reranker getter (passed in) is the only dependency, and that
getter owns its own 503 mapping (see :mod:`search.services.clients`).
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import pyarrow as pa
import pyarrow.compute as pc

from workbench.arrow_answers import compute


if TYPE_CHECKING:
    from collections.abc import Callable

    from search.services.encoders.base import Deadline
    from search.services.encoders.reranker import VLLMReranker


def rerank_by_text(
    get_reranker: Callable[[], VLLMReranker],
    query: str,
    hits: pa.Table,
    *,
    body_column: str | None,
    rerank_n: int,
    n: int,
    deadline: Deadline,
) -> pa.Table:
    """Cross-encoder rerank the top ``rerank_n`` of ``hits``, then return ``n``
    results: the reranked head followed by the remaining first-stage hits.

    Reranking only the head bounds the (slow) cross-encoder cost while letting
    the result list be longer than the reranked window. The reranker is
    text-only — it scores ``query`` jointly with each candidate's body text and
    ignores vectors/images, so with no query text (image-only search), no hits,
    or no declared body column it's a plain top-``n`` and the first-stage order
    is preserved. The head's text is the one column that leaves as Python strings: the reranker's request carries it.
    """
    if not query or hits.num_rows == 0 or not body_column or body_column not in hits.column_names:
        return hits.slice(0, n)
    head = hits.slice(0, rerank_n)
    # `fill_null("")`: frame-joined hits can carry a null body — the reranker rejects
    # null documents, and an empty string scores neutrally instead.
    texts = pc.fill_null(head.column(body_column).cast(pa.string()), "").to_pylist()
    scores = get_reranker().rerank(query, texts, deadline=deadline)
    if len(scores) != head.num_rows:
        # `rerank` guarantees one score per candidate, so a length mismatch is a contract violation to surface, not a
        # tail to silently drop.
        raise ValueError(f"the reranker scored {len(scores)} of {head.num_rows} candidates")
    order = compute("sort_indices", pa.table({"s": pa.array(scores, pa.float64())}), options=pc.SortOptions([("s", "descending")]))
    return pa.concat_tables([head.take(order), hits.slice(rerank_n)]).slice(0, n)
