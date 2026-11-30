"""Descriptor-driven WHERE composition + value escaping — pure string logic.

The filterable field names come from the descriptor's ``search.filterable`` list and compile to equality clauses. The values are
user-supplied query params, so the quote escaping is the injection boundary; the
field names are trusted config (the descriptor), never user input. ``raw`` is
the deliberate exception — user SQL ANDed in verbatim.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence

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
