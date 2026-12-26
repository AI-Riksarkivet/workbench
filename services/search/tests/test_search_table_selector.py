"""A dataset may declare several searches, and ``?table=`` takes one by its name."""

from __future__ import annotations

from collections.abc import Iterable
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import lance
import pyarrow as pa
import pytest

from search.core.config import SearchSettings
from search.services.answer_keys import search_key
from search.services.filters import extract_filters
from search.services.spec import SearchSpec
from search.services.target import resolve_target
from tests.media_catalog import lake, lakehouse_dir, write_table
from workbench.exceptions import ValidationError
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.answers import AnswerKey
from workbench.lancekit.descriptor import DatasetDescriptor
from workbench.lancekit.registry import DatasetHandle, DatasetRegistry, DescribedAnewError


COMMITTED = datetime(2026, 12, 5, tzinfo=UTC)


def _descriptor(searches: list[dict[str, Any]]) -> DatasetDescriptor:
    return DatasetDescriptor.model_validate(
        {
            "id": "lake~corpus",
            "source": "lake",
            "kind": "sjobod",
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
    """An open table's version, commit time and place, which are all that a key takes from it."""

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
    """The dataset ``lake~acme$corpus`` in a directory catalog, whose ``pages`` and ``lines`` declare ``searches``."""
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
    target = resolve_target(_handle(tmp_path, PAGES_AND_LINES), "lines")

    assert target.row_table_name == "lines"


def test_each_table_brings_its_OWN_filterable_fields(tmp_path: Path) -> None:
    handle = _handle(tmp_path, PAGES_AND_LINES)

    pages = resolve_target(handle, "pages")
    lines = resolve_target(handle, "lines")

    assert pages.filterable == ["language"]
    assert lines.filterable == ["hand"]


def _lines_with_frames(root: Path) -> DatasetHandle:
    """A dataset whose search ``lines`` ranks a table of ``frames`` too, and whose hits take their title from ``documents``."""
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
        write_table(root, ["acme", "corpus", name], rows, descriptor=declared)
    settings = SearchSettings.model_validate({**lakehouse_dir(root), "WORKBENCH_OIDC_ENABLED": "false", "WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED": "true"})
    return DatasetRegistry(settings).get(lake("acme$corpus"), LakehouseCaller(subject="dex~reader"))


@pytest.mark.parametrize("table", ["frames", "documents"])
def test_a_search_fails_where_a_table_it_reads_does_not_open(table: str, tmp_path: Path) -> None:
    """Hits found without its ranking, or answered without its titles, would look like all there are."""
    handle = _lines_with_frames(tmp_path)
    folder = Path(handle.dataset(table).uri.removeprefix("file:"))
    for manifest in (folder / "_versions").iterdir():
        manifest.write_bytes(b"<html>502 Bad Gateway</html>")

    with pytest.raises(DescribedAnewError):
        resolve_target(handle, "lines")


def test_every_table_a_search_reads_is_on_its_sources_one_session(tmp_path: Path) -> None:
    """The session is told by its cache ceilings, which the pod's memory budget sets and Lance's defaults do not match."""
    handle = _lines_with_frames(tmp_path)

    target = resolve_target(handle, "lines")

    def ceiling(dataset: Any) -> int:
        caches = dataset.session().cache_diagnostics()
        return int(caches["index"]["backend"]["capacity_bytes"]) + int(caches["metadata"]["backend"]["capacity_bytes"])

    read = {"rows": target.row_ds, "documents": target.documents, "captions": target.caption_dataset()}
    assert target.document_fields == ["title"]
    assert {name: ceiling(dataset) for name, dataset in read.items()} == dict.fromkeys(read, ceiling(SimpleNamespace(session=lambda: handle.session)))


@pytest.mark.parametrize(
    ("searches", "why"),
    [
        pytest.param(PAGES_AND_LINES, "dataset declares no searchable table 'ghost' — declared: pages, lines", id="declared by none"),
        pytest.param(
            [*PAGES_AND_LINES, {"name": "ghost", "row_table": "sheets"}],
            'the search called ghost cannot be used: in the search "ghost", the rows are read from sheets, which is not in this dataset',
            id="declared of a table that is gone",
        ),
    ],
)
def test_a_search_the_dataset_does_not_have_is_refused_with_why(searches: list[dict[str, Any]], why: str, tmp_path: Path) -> None:
    with pytest.raises(ValidationError) as caught:
        resolve_target(_handle(tmp_path, searches), "ghost")

    assert str(caught.value) == why


def test_a_corpus_with_NO_search_block_still_says_so(tmp_path: Path) -> None:
    with pytest.raises(ValidationError) as caught:
        resolve_target(_handle(tmp_path, []), None)

    assert "no search bindings" in str(caught.value)


class _CacheHandle:
    """The parts of a dataset's handle that `search_key` reads, with the tables it opened in ``asked``."""

    def __init__(self, descriptor: DatasetDescriptor, source: str = "lake") -> None:
        self.descriptor = descriptor
        self.id = f"{source}~corpus"
        self.source = SimpleNamespace(name=source)
        self.namespace = ["corpus"]
        self.asked: list[str] = []

    @property
    def declared(self) -> Any:
        return self.descriptor.declared

    def datasets(self, tables: Iterable[str]) -> dict[str, _Table]:
        names = list(tables)
        self.asked += names
        return {name: _Table(name) for name in names}

    def qualified_table(self, table: str) -> str:
        return f"corpus${table}"


#: The settings `search_key` reads.
_SETTINGS: Any = SimpleNamespace(embed_url="http://embed", rerank_url="http://rerank")


def _as_handle(fake: _CacheHandle) -> DatasetHandle:
    return cast("DatasetHandle", fake)


def cache_key(handle: DatasetHandle, spec: SearchSpec, filters: dict[str, str] | None, image: bytes | None) -> AnswerKey | None:
    return search_key(_SETTINGS, handle, spec, filters, image)


def _spec(table: str | None) -> SearchSpec:
    return SearchSpec.model_validate({"q": "cat", "table": table} if table else {"q": "cat"})


def test_two_searchable_tables_never_share_a_cache_entry() -> None:
    handle = _CacheHandle(_descriptor(PAGES_AND_LINES))
    key_alpha = cache_key(_as_handle(handle), _spec(None), None, None)
    key_beta = cache_key(_as_handle(handle), _spec("lines"), None, None)
    assert key_alpha != key_beta, "two different tables' searches share one cache entry — the second caller gets the first table's rows, labelled as its own"


def test_the_signature_consults_the_SELECTED_tables_versions() -> None:
    """A commit to ``lines`` has to change the key of a search of ``lines``."""
    handle = _CacheHandle(_descriptor(PAGES_AND_LINES))
    cache_key(_as_handle(handle), _spec("lines"), None, None)
    assert "lines" in handle.asked, f"the signature versioned {handle.asked} while the caller searched `lines` — its writes can never invalidate this entry"


def test_the_default_and_its_own_name_share_one_entry() -> None:
    handle = _CacheHandle(_descriptor(PAGES_AND_LINES))
    named = cache_key(_as_handle(handle), _spec("pages"), None, None)
    omitted = cache_key(_as_handle(handle), _spec(None), None, None)
    assert named == omitted, "naming the default split one question into two cache entries"


def test_a_filter_is_taken_only_for_a_declared_field_and_only_when_it_has_a_value() -> None:
    assert extract_filters({"language": "sv", "hand": "scribe-2", "doc_id": ""}, ["language", "doc_id"]) == {"language": "sv"}


def test_a_key_names_its_dataset_and_an_answer_whose_tables_are_not_all_known_is_not_kept() -> None:
    descriptor = _descriptor(PAGES_AND_LINES)
    in_lake, in_archive = _CacheHandle(descriptor, "lake"), _CacheHandle(descriptor, "archive")
    unopened = _CacheHandle(descriptor.model_copy(update={"tables": {}}), "lake")

    assert cache_key(_as_handle(in_lake), _spec(None), None, None) != cache_key(_as_handle(in_archive), _spec(None), None, None)
    assert cache_key(_as_handle(unopened), _spec(None), None, None) is None
    # A filter that reads the clock, whose quotes make ``now()`` look like part of a text.
    hidden = SearchSpec.model_validate({"q": "cat", "where": "E'\\'' > now() OR '' = ''"})
    assert cache_key(_as_handle(in_lake), hidden, None, None) is None
