"""Searching ONE of a corpus's several searchable tables.

The descriptor can now declare several (`Declared.searches`). This is the half that lets a caller
pick one: `?table=<name>`, with the corpus's default when omitted.

The test that matters is the REFUSAL. An unknown table must be a 400 naming what is declared, never
a quiet fall-back to the default — a search that answered from a different table than the one asked
for is a wrong answer, and it would be invisible in the results.
"""

from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import lance
import pyarrow as pa
import pytest

from search.core.config import SearchSettings
from search.services.filters import extract_filters
from search.services.spec import SearchSpec
from search.services.target import resolve_target
from tests.media_catalog import lake, lakehouse_dir, write_table
from workbench.exceptions import ValidationError
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.descriptor import DatasetDescriptor
from workbench.lancekit.registry import DatasetHandle, DatasetRegistry


COMMITTED = datetime(2026, 12, 5, tzinfo=UTC)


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
                    "committed_at": COMMITTED.isoformat(),
                    "fragments": 1,
                    "deleted_rows": 0,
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
    """A table at version 1 as `search_key` reads it (`DatasetHandle.dataset`): its version, commit time and place."""

    def __init__(self, name: str) -> None:
        self.name = name
        self.version = 1
        self.uri = f"/tables/{name}.lance"

    def get_version(self) -> dict[str, Any]:
        return {"version": 1, "timestamp": COMMITTED}


PAGES_AND_LINES = [
    {"name": "pages", "row_table": "pages", "filterable": ["language"]},
    {"name": "lines", "row_table": "lines", "filterable": ["hand"]},
]


def _handle(root: Path, searches: list[dict[str, Any]]) -> DatasetHandle:
    """The dataset ``lake~acme$corpus`` on a real directory catalog, its tables ``pages`` and ``lines`` stamped with a
    descriptor declaring ``searches``, opened through the real registry as a caller."""
    declared = {"identity": {"key_fields": ["doc_id"], "doc_key": "doc_id"}, "searches": searches}
    rows = pa.table({"doc_id": ["d1"], "text": ["a line"], "language": ["sv"], "hand": ["scribe-1"]})
    for table in ("pages", "lines"):
        write_table(root, ["acme", "corpus", table], rows, descriptor=declared)
    settings = SearchSettings.model_validate({**lakehouse_dir(root), "WORKBENCH_OIDC_ENABLED": "false", "WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED": "true"})
    return DatasetRegistry(settings).get(lake("acme$corpus"), LakehouseCaller(subject="dex~reader"))


def test_omitting_the_table_selects_the_corpus_DEFAULT(tmp_path: Path) -> None:
    target = resolve_target(_handle(tmp_path, PAGES_AND_LINES), None)

    assert target.row_table_name == "pages"


def test_naming_a_table_searches_THAT_table(tmp_path: Path) -> None:
    """The capability, stated directly: it used to be impossible."""
    target = resolve_target(_handle(tmp_path, PAGES_AND_LINES), "lines")

    assert target.row_table_name == "lines"


def test_each_table_brings_its_OWN_filterable_fields(tmp_path: Path) -> None:
    """`filterable` is declared per table. Carrying the default's list onto another table would
    accept filters for fields the searched rows do not have, and drop the ones they do."""
    handle = _handle(tmp_path, PAGES_AND_LINES)

    pages = resolve_target(handle, "pages")
    lines = resolve_target(handle, "lines")

    assert pages.filterable == ["language"]
    assert lines.filterable == ["hand"]


def test_the_rows_a_search_reads_are_the_pinned_tables_on_the_callers_own_session(tmp_path: Path) -> None:
    """The row table's, the document table's and the caption table's datasets are the ones their tables are pinned at,
    opened on the caller's lance session, whose ceilings are the pod's budget's (`workbench.lancekit.sessions`), never
    one made at Lance's defaults per request."""
    declared = {
        "identity": {"key_fields": ["doc_id"], "doc_key": "doc_id"},
        "document": {"table": "documents", "media_blob": "media"},
        "display": {"title": ["title"]},
        "searches": [
            {
                "name": "lines",
                "row_table": "lines",
                "vectors": {"scene": {"table": "frames", "column": "vec", "dim": 2, "query_encoder": "text", "caption_source": "caption"}},
            }
        ],
    }
    tables = {
        "lines": pa.table({"doc_id": ["d1"], "text": ["a line"]}),
        "documents": pa.table(
            {"doc_id": ["d1"], "title": ["A letter"], "media": lance.blob_array([b"\x00"])},
            schema=pa.schema([pa.field("doc_id", pa.utf8()), pa.field("title", pa.utf8()), lance.blob_field("media")]),
        ),
        "frames": pa.table({"doc_id": ["d1"], "vec": pa.array([[0.0, 1.0]], pa.list_(pa.float32(), 2)), "caption": ["a frame"]}),
    }
    for name, rows in tables.items():
        write_table(tmp_path, ["acme", "corpus", name], rows, descriptor=declared)
    settings = SearchSettings.model_validate({**lakehouse_dir(tmp_path), "WORKBENCH_OIDC_ENABLED": "false", "WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED": "true"})
    handle = DatasetRegistry(settings).get(lake("acme$corpus"), LakehouseCaller(subject="dex~reader"))

    target = resolve_target(handle, "lines")

    def ceiling(dataset: Any) -> int:
        caches = dataset.session().cache_diagnostics()
        return int(caches["index"]["backend"]["capacity_bytes"]) + int(caches["metadata"]["backend"]["capacity_bytes"])

    read = {"rows": target.row_ds, "documents": target.documents, "captions": target.caption_dataset()}
    assert (target.row_ds.version, target.document_fields) == (target.row_tbl.version, ["title"])
    assert {name: ceiling(dataset) for name, dataset in read.items()} == dict.fromkeys(read, handle.sessions.lance_ceiling)


def test_an_UNKNOWN_table_is_refused_and_names_what_IS_declared(tmp_path: Path) -> None:
    """No fall-back. Answering from the default would be a wrong answer that looks like a right one,
    and a refusal that does not name the alternatives cannot be acted on."""
    handle = _handle(tmp_path, PAGES_AND_LINES)

    with pytest.raises(ValidationError) as caught:
        resolve_target(handle, "ghost")

    message = str(caught.value)
    assert "ghost" in message
    assert "pages" in message and "lines" in message


def test_a_corpus_with_NO_search_block_still_says_so(tmp_path: Path) -> None:
    """The pre-existing message, unchanged — a different failure from naming an unknown table."""
    with pytest.raises(ValidationError) as caught:
        resolve_target(_handle(tmp_path, []), None)

    assert "no search bindings" in str(caught.value)


# ── the result cache must SEE the selector  ─────────────────────────────
#
# `cache_key` omitted `spec.table` and `version_signature` read the DEFAULT `declared.search`, so
# two searches over different tables of one corpus collided on one entry — and the stale rows carry
# `_table` stamped from the first table, labelling the wrong answer as correct. Worse, writes to the
# NON-default table never advanced any version in the key, so the collision was uninvalidatable.
# Re-verified 2026-08-28: armed, not firing (no in-repo descriptor declares two searches yet) —
# insurance bought before the first one exists.


class _CacheHandle:
    """What `cache_key` touches of a handle: the descriptor, the id, and each table's open, which answers a table at
    version 1 and does no Lance IO."""

    def __init__(self, descriptor: DatasetDescriptor, source: str = "lake") -> None:
        self.descriptor = descriptor
        self.id = f"{source}~corpus"
        self.source = SimpleNamespace(name=source)
        self.namespace = ["corpus"]
        self.asked: list[str] = []

    @property
    def declared(self) -> Any:
        return self.descriptor.declared

    def dataset(self, table: str) -> _Table:
        self.asked.append(table)
        return _Table(table)

    def qualified_table(self, table: str) -> str:
        return f"corpus${table}"


#: The settings `search_key` reads: the model endpoints a query is embedded and reranked by.
_SETTINGS: Any = SimpleNamespace(embed_url="http://embed", rerank_url="http://rerank")


def _as_handle(fake: _CacheHandle) -> DatasetHandle:
    """Cast the structural stand-in to the nominal parameter type, at ONE seam; the fake's own type stays on the test's
    variable, so `.asked` stays checked."""
    return cast("DatasetHandle", fake)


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
