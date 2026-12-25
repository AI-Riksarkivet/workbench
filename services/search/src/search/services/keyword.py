"""Rank a table's rows by the words they hold."""

from __future__ import annotations

from typing import TYPE_CHECKING

from workbench.lancekit.read_summary import scan


if TYPE_CHECKING:
    from collections.abc import Sequence

    import lance
    import pyarrow as pa
    from lance.query import FullTextQuery


def keyword_search(
    table: lance.LanceDataset,
    query: FullTextQuery,
    *,
    payload_columns: Sequence[str],
    n: int,
    where: str | None,
    prefilter: bool = True,
    with_row_id: bool = False,
) -> pa.Table:
    """The ``n`` rows of ``table`` that ``query`` finds, best first, each with ``payload_columns`` and its ``_score``.

    Rows of one score in fragments no index covers come in no fixed order, and such a score may differ in its last digit
    from one search to the next: Lance scores them as it reads them (measured on pylance 15.0.0).
    """
    return scan(table, columns=[*payload_columns, "_score"], full_text_query=query, limit=n, filter=where or None, prefilter=prefilter, with_row_id=with_row_id)
