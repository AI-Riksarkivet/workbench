"""Descriptor-driven WHERE composition + value escaping — pure string logic.

The filterable field names come from the descriptor's ``search.filterable`` list and compile to equality clauses. The values are
user-supplied query params, so the quote escaping is the injection boundary; the
field names are trusted config (the descriptor), never user input. ``raw`` is
the deliberate exception — user SQL ANDed in verbatim.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Final

from search.services.spec import SearchMode, SearchSpec
from workbench.lancekit.capability_tables import TOPIC_FILTER
from workbench.lancekit.predicate import eq


def extract_filters(params: Mapping[str, str], filterable: Sequence[str]) -> dict[str, str]:
    """Pick the descriptor-declared filter params out of a query-string/form mapping.

    Only names in ``filterable`` are honored (everything else in the request is
    someone else's parameter), and empty values read as "filter not set".
    """
    out: dict[str, str] = {}
    for field in filterable:
        value = params.get(field)
        if value:
            out[field] = value
    return out


#: How each composite and usual mode finds its hits, in words; any other is a vector space by the name it is declared under.
_BY: Final = {
    SearchMode.FTS.value: "by keyword",
    SearchMode.SEMANTIC.value: "by meaning",
    SearchMode.HYBRID.value: "by keyword and meaning",
    SearchMode.ALL.value: "every way there is",
}


def search_in_words(spec: SearchSpec, filters: Mapping[str, str]) -> list[str]:
    """What a search asks, a phrase each (`workbench.lancekit.read_summary.asked`)."""
    words = [f"“{spec.q or spec.q_vec}” {_BY.get(spec.mode, f'by {spec.mode}')}"] if spec.q or spec.q_vec else []
    words += [f"{field} is {value}" for field, value in filters.items()]
    if spec.where and spec.where.strip():
        words.append(f"where {spec.where.strip()}")
    return [*words, "reranked" if spec.rerank else "", f"the best {spec.n}"]


def build_where_clause(
    *,
    filters: Mapping[str, str],
    filterable: Sequence[str],
    topic_columns: Sequence[str] = (),
    raw: str | None = None,
) -> str | None:
    """Compose the SQL WHERE clause for the descriptor-declared metadata filters.

    Each filterable field compiles to an equality clause; the ``topic`` field
    expands over the topic layers (OR-equality over ``topic_columns``,
    dropped when the table has no layers). ``raw`` is a user-typed SQL
    expression ANDed in verbatim (wrapped in parens) — intentionally *not*
    quoted, since it is meant to be SQL, not a value.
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
        clauses.append(eq(field, value))
    if raw and raw.strip():
        clauses.append(f"({raw})")
    return " AND ".join(clauses) if clauses else None
