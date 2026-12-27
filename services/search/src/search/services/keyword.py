"""Rank a table's rows by the words they hold."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from workbench.lancekit.cells import ROW_ID, as_it_is, read_found, shortened


if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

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
    with_row_id: bool = False,
    scan: Mapping[str, Any] | None = None,
) -> pa.Table:
    """The ``n`` rows of ``table`` that ``query`` finds, best first, each with ``payload_columns`` and its ``_score``. ``scan`` is the
    scanner's own further options.

    Rows of one score in fragments no index covers come in no fixed order, and such a score may differ in its last digit
    from one search to the next: Lance scores them as it reads them (measured on pylance 15.0.0).
    """
    rows = read_found(
        table,
        {name: as_it_is(name) for name in payload_columns},
        shortened(),
        ranked=["_score"],
        full_text_query=query,
        limit=n,
        filter=where or None,
        prefilter=True,
        **(scan or {}),
    )
    return rows if with_row_id else rows.drop_columns([ROW_ID])
