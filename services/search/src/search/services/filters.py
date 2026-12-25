"""A search's filters, as SQL and in words."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Final

import pyarrow as pa

from search.services.spec import SearchMode, SearchSpec
from workbench.lancekit.capability_tables import TOPIC_FILTER
from workbench.lancekit.predicate import eq, holds


def extract_filters(params: Mapping[str, str], filterable: Sequence[str]) -> dict[str, str]:
    """The non-empty values ``params`` gives for the fields the search declares ``filterable``."""
    out: dict[str, str] = {}
    for field in filterable:
        value = params.get(field)
        if value:
            out[field] = value
    return out


#: How each named mode ranks, in words; any other is called by its key.
_BY: Final = {
    SearchMode.FTS.value: "by keyword",
    SearchMode.SEMANTIC.value: "by meaning",
    SearchMode.HYBRID.value: "by keyword and meaning",
    SearchMode.ALL.value: "every way there is",
}


def search_in_words(spec: SearchSpec, filters: Mapping[str, str]) -> list[str]:
    """What a search asks, as phrases for `workbench.lancekit.read_summary.asked`, which drops the empty ones."""
    words = [f"“{spec.q or spec.q_vec}” {_BY.get(spec.mode, f'by {spec.mode}')}"] if spec.q or spec.q_vec else []
    words += [f"{field} is {value}" for field, value in filters.items()]
    if spec.where and spec.where.strip():
        words.append(f"where {spec.where.strip()}")
    return [*words, "reranked" if spec.rerank else "", f"the best {spec.n}"]


def build_where_clause(
    *,
    schema: pa.Schema,
    filters: Mapping[str, str],
    filterable: Sequence[str],
    topic_columns: Sequence[str] = (),
    raw: str | None = None,
) -> str | None:
    """The search's SQL filter over a table of ``schema``: an equality for each field in ``filters``, its value read as the
    column's own type, and the caller's own ``raw``, ANDed together.

    ``topic`` is no column's name: it matches any of ``topic_columns``, and filters nothing where the table has none. Values
    are escaped. ``raw`` is SQL by design and goes in as it is.
    """
    clauses: list[str] = []
    for field in filterable:
        value = filters.get(field)
        if not value:
            continue
        if field == TOPIC_FILTER:
            if topic_columns:
                ors = " OR ".join(eq(col, value) for col in topic_columns)
                clauses.append(f"({ors})")
            continue
        # A column the table lacks is named by Lance, which refuses it.
        clauses.append(holds(schema.field(field), value) if field in schema.names else eq(field, value))
    if raw and raw.strip():
        clauses.append(f"({raw})")
    return " AND ".join(clauses) if clauses else None
