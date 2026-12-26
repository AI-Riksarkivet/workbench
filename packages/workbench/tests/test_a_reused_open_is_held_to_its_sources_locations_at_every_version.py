"""A table handed out from a reused open reads the version its source's locations were checked at, and no other.

An open is reused for up to its vend's life, moved to the latest version at each hand-out. A writer that registers a storage
base outside the source (`lance_docs/lance/format/table/layout.md` § Base Path System) and appends to it is refused there.
Driven through the real registry over a real ``dir`` catalog: a table handed out
before the plant reads, by scan and by search, only what was checked; the next hand-out is refused; rows appended
without a plant are read by the next hand-out; and a reuse asks the catalog nothing (on Sjöbod a DescribeTable vends a
credential), a new version included, and a hand-out past its vend opens again.
"""

from __future__ import annotations

import time
from pathlib import Path

import lance
import pyarrow as pa
import pytest
from lance.namespace import DirectoryNamespace
from lance.query import MatchQuery
from lance_namespace import DescribeTableRequest, DescribeTableResponse

from tests.media_catalog import lakehouse_dir, write_table
from workbench.exceptions import ForbiddenError
from workbench.governed.deps import ANONYMOUS_CALLER
from workbench.lancekit import registry
from workbench.lancekit.confined import as_request
from workbench.lancekit.introspect import TableAt
from workbench.lancekit.read_at import ReadAt
from workbench.media.config import MediaSettings


def _plant(uri: str, elsewhere: Path) -> None:
    """A writer registers a storage base outside the source and appends a row to it."""
    lance.dataset(uri).add_bases([lance.DatasetBasePath(f"file://{elsewhere}", name="planted", is_dataset_root=True)])
    lance.write_dataset(pa.table({"doc_id": ["planted"]}), uri, mode="append", target_bases=["planted"])


def _rows(table: lance.LanceDataset) -> tuple[list[str], list[str]]:
    """What a scan and a search of ``table`` read."""
    found = table.to_table(columns=["doc_id"], full_text_query=MatchQuery("a b planted", "doc_id"))
    return sorted(table.to_table().column("doc_id").to_pylist()), sorted(found.column("doc_id").to_pylist())


@pytest.fixture
def opened(tmp_path: Path) -> tuple[registry.DatasetHandle, str]:
    written = write_table(tmp_path / "catalog", ["wh", "ns", "chunks"], pa.table({"doc_id": ["a"]}))
    datasets = registry.DatasetRegistry(MediaSettings.model_validate(lakehouse_dir(str(tmp_path / "catalog"))))
    return datasets.get("lake~wh$ns", ANONYMOUS_CALLER), written.uri


def test_a_table_handed_out_reads_the_version_that_was_checked(opened: tuple[registry.DatasetHandle, str], tmp_path: Path) -> None:
    handle, uri = opened
    table = handle.dataset("chunks")

    _plant(uri, tmp_path / "elsewhere")

    assert _rows(table) == (["a"], ["a"])


def test_a_base_planted_after_a_hand_out_is_refused_on_the_next_one(opened: tuple[registry.DatasetHandle, str], tmp_path: Path) -> None:
    handle, uri = opened
    handle.dataset("chunks")
    _plant(uri, tmp_path / "elsewhere")

    with pytest.raises(ForbiddenError, match="does not admit table 'chunks': it registers a storage base outside the locations it declares"):
        handle.dataset("chunks")


def test_rows_appended_after_a_hand_out_are_read_by_the_next_one(opened: tuple[registry.DatasetHandle, str]) -> None:
    handle, uri = opened
    handle.dataset("chunks")
    lance.write_dataset(pa.table({"doc_id": ["b"]}), uri, mode="append")

    assert _rows(handle.dataset("chunks")) == (["a", "b"], ["a", "b"])


@pytest.fixture
def described(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Every DescribeTable the directory catalog answers that may vend (on Sjöbod, each is a credential vended); one that
    asks for no vend (a table's identity, asked on each reuse) mints none and is not counted."""
    calls: list[str] = []
    real = DirectoryNamespace.describe_table

    def counted(self: DirectoryNamespace, request: DescribeTableRequest) -> DescribeTableResponse:
        request = as_request(DescribeTableRequest, request)
        if request.vend_credentials is not False:
            calls.append("describe_table")
        return real(self, request)

    monkeypatch.setattr(DirectoryNamespace, "describe_table", counted)
    return calls


def test_a_hand_out_asks_the_catalog_for_no_vend_while_its_open_is_good(opened: tuple[registry.DatasetHandle, str], described: list[str]) -> None:
    handle, uri = opened
    counts: list[int] = []
    for change in (None, None, "append"):
        if change:
            lance.write_dataset(pa.table({"doc_id": ["b"]}), uri, mode="append")
        before = len(described)
        handle.dataset("chunks")
        counts.append(len(described) - before)

    # The dataset's own open opened the table, which every hand-out since reuses, moved to a new version where there is one.
    assert counts == [0, 0, 0]


def test_a_hand_out_past_its_vend_opens_again(opened: tuple[registry.DatasetHandle, str], described: list[str]) -> None:
    handle, _uri = opened
    handle.dataset("chunks")
    handle.clock = lambda: time.monotonic() + registry.UNEXPIRING_OPEN_TTL_S
    before = len(described)

    handle.dataset("chunks")

    assert len(described) - before == 1


def test_a_read_at_a_named_version_is_held_to_the_sources_locations_at_that_version(opened: tuple[registry.DatasetHandle, str], tmp_path: Path) -> None:
    handle, uri = opened
    # The page opened the table before the plant, so the caller holds an open of it.
    before = TableAt.of(handle.dataset("chunks"))
    _plant(uri, tmp_path / "elsewhere")
    planted = TableAt.of(lance.dataset(uri))

    def at(version: TableAt) -> registry.PinnedHandle:
        return handle.at(ReadAt(versions={"chunks": version}))

    assert at(before).dataset("chunks").to_table().column("doc_id").to_pylist() == ["a"]
    with pytest.raises(ForbiddenError, match="does not admit table 'chunks': it registers a storage base outside the locations it declares"):
        at(planted).dataset("chunks")
