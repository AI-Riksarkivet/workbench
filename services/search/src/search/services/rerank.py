"""Put a search's best hits in the order a cross-encoder scores them."""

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
    """The best ``n`` of ``hits``, the first ``rerank_n`` of them ordered by the cross-encoder.

    Hits past ``rerank_n`` follow in their own order. The cross-encoder scores text against text, so nothing is reordered
    where there is no query text or no body column.

    Raises:
        ValueError: The reranker answered another number of scores than it was given texts.
        httpx.HTTPError: The reranker did not answer within ``deadline``, or answered an error.
    """
    if hits.num_rows == 0:
        return hits
    if not query or not body_column or body_column not in hits.column_names:
        return hits.slice(0, n)
    head = hits.slice(0, rerank_n)
    # A hit may have no body, and the reranker takes only text.
    texts = pc.fill_null(head.column(body_column).cast(pa.string()), "").to_pylist()
    scores = get_reranker().rerank(query, texts, deadline=deadline)
    if len(scores) != head.num_rows:
        raise ValueError(f"the reranker scored {len(scores)} of {head.num_rows} candidates")
    order = compute("sort_indices", pa.table({"s": pa.array(scores, pa.float64())}), options=pc.SortOptions([("s", "descending")]))
    return pa.concat_tables([head.take(order), hits.slice(rerank_n)]).slice(0, n)
