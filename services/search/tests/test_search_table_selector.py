"""Searching ONE of a corpus's several searchable tables.

The descriptor can now declare several (`Declared.searches`). This is the half that lets a caller
pick one: `?table=<name>`, with the corpus's default when omitted.

The test that matters is the REFUSAL. An unknown table must be a 400 naming what is declared, never
a quiet fall-back to the default — a search that answered from a different table than the one asked
for is a wrong answer, and it would be invisible in the results.
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any, cast

import pytest

from search.services.filters import extract_filters
from search.services.spec import SearchSpec
from search.services.target import resolve_target
from workbench.exceptions import NotFoundError, ValidationError
from workbench.lancekit.descriptor import DatasetDescriptor
from workbench.lancekit.registry import DatasetHandle


def _descriptor(searches: list[dict[str, Any]]) -> DatasetDescriptor:
    return DatasetDescriptor.model_validate(
        {
            "id": "lake~corpus",
            "source": "lake",
            "kind": "rask",
            "tables": {
                name: {
                    "name": name,
                    "row_count": 1,
                    "version": 1,
                    "columns": [
                        {"name": "doc_id", "arrow_type": "string", "nullable": False},
                        {"name": "text", "arrow_type": "string", "nullable": True},
                    ],
                    "indexes": [],
                }
                for name in {s["row_table"] for s in searches}
            },
            "declared": {
                "identity": {"key_fields": ["doc_id"], "doc_key": "doc_id"},
                "searches": searches,
            },
        }
    )


class _Table:
    """A LanceDB table stand-in. `row_ds` is typed `Any` on `SearchTarget` and only carried through
    to the query layer, so a sentinel is enough — and naming it makes an accidental use obvious."""

    def __init__(self, name: str) -> None:
        self.name = name
        self.version = 1
        self.uri = f"/tables/{name}.lance"

    def get_version(self) -> dict[str, Any]:
        return {"version": 1, "timestamp": "2026-12-05 00:00:00"}

    def to_lance(self) -> str:
        return f"lance-dataset:{self.name}"


class _Handle:
    """The bits of `DatasetHandle` that `resolve_target` touches.

    A structural stand-in, not a subclass: building a real handle needs a catalog, and the
    function under test only reads `descriptor`, `open_table` and `sync_table_info`. Call sites
    go through `_as_handle`, the one seam where the stand-in is cast to the nominal type.
    """

    def __init__(self, descriptor: DatasetDescriptor) -> None:
        self.descriptor = descriptor
        self.opened: list[str] = []

    @property
    def declared(self) -> Any:
        return self.descriptor.declared

    def open_table(self, name: str) -> _Table:
        self.opened.append(name)
        if name not in self.descriptor.tables:
            raise NotFoundError(f"table {name} not found")
        return _Table(name)

    def sync_table_info(self, _name: str, _version: int) -> None:
        return None


def _as_handle(fake: _Handle) -> DatasetHandle:
    """Cast the structural stand-in to the nominal parameter type, at ONE seam.

    `resolve_target`/`cache_key` take `DatasetHandle`, but a real one cannot be built without a Lance
    DB on disk; the fakes carry exactly the attributes those functions read. Keeping the fake's own
    type on the test-local variable is deliberate — `.opened`/`.asked` assertions stay checked."""
    return cast("DatasetHandle", fake)


PAGES_AND_LINES = [
    {"name": "pages", "row_table": "pages", "filterable": ["language"]},
    {"name": "lines", "row_table": "lines", "filterable": ["hand"]},
]


def test_omitting_the_table_selects_the_corpus_DEFAULT() -> None:
    handle = _Handle(_descriptor(PAGES_AND_LINES))

    target = resolve_target(_as_handle(handle), None)

    assert target.row_table_name == "pages"


def test_naming_a_table_searches_THAT_table() -> None:
    """The capability, stated directly: it used to be impossible."""
    handle = _Handle(_descriptor(PAGES_AND_LINES))

    target = resolve_target(_as_handle(handle), "lines")

    assert target.row_table_name == "lines"


def test_each_table_brings_its_OWN_filterable_fields() -> None:
    """`filterable` is declared per table. Carrying the default's list onto another table would
    accept filters for fields the searched rows do not have, and drop the ones they do."""
    handle = _Handle(_descriptor(PAGES_AND_LINES))

    pages = resolve_target(_as_handle(handle), "pages")
    lines = resolve_target(_as_handle(handle), "lines")

    assert pages.filterable == ["language"]
    assert lines.filterable == ["hand"]


def test_an_UNKNOWN_table_is_refused_and_names_what_IS_declared() -> None:
    """No fall-back. Answering from the default would be a wrong answer that looks like a right one,
    and a refusal that does not name the alternatives cannot be acted on."""
    handle = _Handle(_descriptor(PAGES_AND_LINES))

    with pytest.raises(ValidationError) as caught:
        resolve_target(_as_handle(handle), "ghost")

    message = str(caught.value)
    assert "ghost" in message
    assert "pages" in message and "lines" in message


def test_a_corpus_with_NO_search_block_still_says_so() -> None:
    """The pre-existing message, unchanged — a different failure from naming an unknown table."""
    handle = _Handle(_descriptor([]))

    with pytest.raises(ValidationError) as caught:
        resolve_target(_as_handle(handle), None)

    assert "no search bindings" in str(caught.value)


def test_a_LEGACY_single_table_corpus_resolves_exactly_as_before() -> None:
    """Every descriptor on disk carries `search: {...}`. The selector must not have changed what
    they do."""
    descriptor = DatasetDescriptor.model_validate(
        {
            "id": "lake~corpus",
            "source": "lake",
            "kind": "rask",
            "tables": {
                "chunks": {
                    "name": "chunks",
                    "row_count": 1,
                    "version": 1,
                    "columns": [{"name": "doc_id", "arrow_type": "string", "nullable": False}],
                    "indexes": [],
                }
            },
            "declared": {
                "identity": {"key_fields": ["doc_id"], "doc_key": "doc_id"},
                "search": {"row_table": "chunks"},
            },
        }
    )

    target = resolve_target(_as_handle(_Handle(descriptor)), None)

    assert target.row_table_name == "chunks"


# ── the result cache must SEE the selector  ─────────────────────────────
#
# `cache_key` omitted `spec.table` and `version_signature` read the DEFAULT `declared.search`, so
# two searches over different tables of one corpus collided on one entry — and the stale rows carry
# `_table` stamped from the first table, labelling the wrong answer as correct. Worse, writes to the
# NON-default table never advanced any version in the key, so the collision was uninvalidatable.
# Re-verified 2026-08-28: armed, not firing (no in-repo descriptor declares two searches yet) —
# insurance bought before the first one exists.


class _CacheHandle(_Handle):
    """`_Handle` plus what `cache_key` touches: the id, and each table's open, which answers a table at version 1 and
    does no Lance IO."""

    def __init__(self, descriptor: DatasetDescriptor, source: str = "lake") -> None:
        super().__init__(descriptor)
        self.id = f"{source}~corpus"
        self.source = SimpleNamespace(name=source)
        self.namespace = ["corpus"]
        self.asked: list[str] = []

    def dataset(self, table: str) -> _Table:
        self.asked.append(table)
        return _Table(table)

    def qualified_table(self, table: str) -> str:
        return f"corpus${table}"


#: The settings `search_key` reads: the model endpoints a query is embedded and reranked by.
_SETTINGS: Any = SimpleNamespace(embed_url="http://embed", rerank_url="http://rerank")


def cache_key(handle: Any, spec: SearchSpec, filters: Any, image: Any) -> Any:
    from search.services.answer_keys import search_key

    return search_key(_SETTINGS, handle, spec, filters, image)


def _spec(table: str | None) -> SearchSpec:
    return SearchSpec.model_validate({"q": "cat", "table": table} if table else {"q": "cat"})


def test_two_searchable_tables_never_share_a_cache_entry() -> None:
    """Half one: the KEY must differ when the selected table differs."""
    handle = _CacheHandle(_descriptor(PAGES_AND_LINES))
    key_alpha = cache_key(_as_handle(handle), _spec(None), None, None)
    key_beta = cache_key(_as_handle(handle), _spec("lines"), None, None)
    assert key_alpha != key_beta, "two different tables' searches share one cache entry — the second caller gets the first table's rows, labelled as its own"


def test_the_signature_consults_the_SELECTED_tables_versions() -> None:
    """Half two: invalidation must track the table actually searched — a write to `lines` must be
    able to change the key of a `lines` search, which it cannot while the signature reads the
    default's tables."""
    handle = _CacheHandle(_descriptor(PAGES_AND_LINES))
    cache_key(_as_handle(handle), _spec("lines"), None, None)
    assert "lines" in handle.asked, f"the signature versioned {handle.asked} while the caller searched `lines` — its writes can never invalidate this entry"


def test_the_default_and_its_own_name_share_one_entry() -> None:
    """The collapse rule: `?table=<default's name>` and an omitted selector ask ONE question and
    must hit one entry — keying on the raw selector string would split it into two."""
    handle = _CacheHandle(_descriptor(PAGES_AND_LINES))
    named = cache_key(_as_handle(handle), _spec("pages"), None, None)
    omitted = cache_key(_as_handle(handle), _spec(None), None, None)
    assert named == omitted, "naming the default split one question into two cache entries"


def test_a_filter_is_taken_only_for_a_declared_field_and_only_when_it_has_a_value() -> None:
    """Every other request parameter is someone else's, and an empty value is a filter not set."""
    assert extract_filters({"language": "sv", "hand": "scribe-2", "doc_id": ""}, ["language", "doc_id"]) == {"language": "sv"}


def test_a_key_names_its_dataset_and_an_answer_whose_tables_are_not_all_known_is_not_kept() -> None:
    """Two datasets of two sources declaring byte-identical searches over tables at the same version and place never
    share a key; and where the dataset was not found to hold a table its search names, or a filter depends on the moment
    it runs, the hits are kept nowhere."""
    descriptor = _descriptor(PAGES_AND_LINES)
    in_lake, in_archive = _CacheHandle(descriptor, "lake"), _CacheHandle(descriptor, "archive")
    unopened = _CacheHandle(descriptor.model_copy(update={"tables": {}}), "lake")

    assert cache_key(_as_handle(in_lake), _spec(None), None, None) != cache_key(_as_handle(in_archive), _spec(None), None, None)
    assert cache_key(_as_handle(unopened), _spec(None), None, None) is None
    # A filter that names a function of the moment is kept nowhere, however its quoting hides the call.
    hidden = SearchSpec.model_validate({"q": "cat", "where": "E'\\'' > now() OR '' = ''"})
    assert cache_key(_as_handle(in_lake), hidden, None, None) is None
