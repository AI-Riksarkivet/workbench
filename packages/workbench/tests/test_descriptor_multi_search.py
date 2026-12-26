"""A corpus can declare more than one searchable table.

`declared.search` was a single object, so a corpus exposed exactly one searchable table however many
it held — you could pick a DATASET but never a table within it. The bindings that make a table
searchable (fts, vectors, filterable) are per-TABLE, so they had to travel with the table rather than
sit beside one privileged one.

The shape mirrors `atlas`, which solved the same problem first: a named list, each entry bound to its
own table. The interesting tests are the COMPATIBILITY ones — descriptors are files written by hand
and by seeding scripts, and a contract change that needed all of them rewritten would have made this
feature's blast radius every corpus.
"""

from __future__ import annotations

from typing import Any

from workbench.lancekit.descriptor import Declared


IDENTITY: dict[str, Any] = {"key_fields": ["doc_id"], "doc_key": "doc_id"}


def declared(**extra: Any) -> Declared:
    return Declared.model_validate({"identity": IDENTITY, **extra})


# --------------------------------------------------------------------------------------------------
# Compatibility — every descriptor on disk keeps working
# --------------------------------------------------------------------------------------------------


def test_the_served_JSON_still_carries_search_beside_searches() -> None:
    """The frontend reads `declared.search` today. Dropping it from the wire to add a list would
    break every zone in the same commit that added the capability, so it is a COMPUTED field."""
    body = declared(search={"row_table": "chunks"}).model_dump()

    assert body["search"]["row_table"] == "chunks"
    assert [s["row_table"] for s in body["searches"]] == ["chunks"]


def test_the_legacy_key_does_not_survive_as_an_untyped_EXTRA() -> None:
    """`Declared` is `extra="allow"`. Without popping the key the translation would be cosmetic:
    `search` would linger as an unvalidated dict while the real list stayed empty."""
    d = declared(search={"row_table": "chunks"})

    assert (d.__pydantic_extra__ or {}).get("search") is None
    assert d.search is not None, "the property, not the leftover extra"


def test_an_explicit_searches_list_WINS_over_a_legacy_key() -> None:
    """A descriptor carrying both is stating the new shape; the legacy key is then a leftover."""
    d = Declared.model_validate({"identity": IDENTITY, "search": {"row_table": "old"}, "searches": [{"name": "new", "row_table": "new"}]})

    assert [s.row_table for s in d.searches] == ["new"]


# --------------------------------------------------------------------------------------------------
# The capability itself
# --------------------------------------------------------------------------------------------------


def test_a_table_resolves_BY_NAME() -> None:
    d = declared(searches=[{"name": "pages", "row_table": "pages"}, {"name": "lines", "row_table": "lines"}])

    lines, default = d.search_named("lines"), d.search_named(None)
    assert lines is not None and lines.row_table == "lines"
    assert default is not None and default.name == "pages", "None selects the default"
