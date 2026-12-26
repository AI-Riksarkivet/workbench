"""A table's versions and tags, and the versions of a dataset's other tables that go with one of them.

THE LIST is Lance's own, read from the caller's open of the table (`lance_docs/lance/guide/read_and_write.md`): each version's
number, commit time and rows from its manifest, what wrote it from its transaction, and the tags that name one
(`lance_docs/lance/guide/tags_and_branches.md`), read-only. A page of the newest reads that page's manifests alone where the
store lists them in order (V2 paths, `LanceDataset.versions` of pylance 15.0.0): measured 2026-12-22 on a local table of
1,501 versions, a page of 26 in 35 ms cold and 9 ms after, their transactions in 7 ms, 300 tags in 8 ms, the versions'
numbers alone in 9 ms, every manifest in 546 ms.

WHO wrote a version only a lakehouse records. Its history door answers it a page at a time beside the same versions
(``GET /management/v1/table/{id}/history``, `docs/sjobod/catalog-openapi.json`), asked as the caller the dataset is read
as; what it says of each version's operation is used in place of reading the transactions again. A lakehouse that will
not or cannot say answers the versions with why nobody is named; any other source keeps no such record
(:class:`Provenance`).

THE DATASET AS IT WAS at a version of one table is every table at the version current when that one was committed
(:func:`as_of`): the state a reader of that moment had, where every other table at its latest would be a dataset that
never was. Two cases have no such version, and are read at the nearest and said (:class:`Unmatched`): a table first
written later (tables of one load are written seconds apart, so an early version of the first would otherwise name a
dataset without the rest), and one whose version of then cleanup removed.
"""

from __future__ import annotations

import contextvars
import logging
import re
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC
from enum import StrEnum
from typing import Any, Final
from urllib.parse import quote

import httpx
import lance
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field
from pydantic import ValidationError as MalformedError

from workbench.deadline import request_within
from workbench.exceptions import NotFoundError, UnprocessableError
from workbench.governed.token_exchange import LakehouseCaller
from workbench.lancekit.catalog import CALL_TIMEOUT_S, bounded
from workbench.lancekit.introspect import VERSION_WRITTEN, TableAt
from workbench.lancekit.one_read import TABLES_AT_ONCE
from workbench.lancekit.read_at import ReadAt, VersionGoneError, checkout
from workbench.lancekit.read_summary import opened, unmeasured
from workbench.lancekit.registry import DatasetHandle
from workbench.lancekit.unreadable import unreadable
from workbench.source_names import check_segments
from workbench.sources import SjobodSource, SourceIdentity


logger = logging.getLogger(__name__)

#: The versions a page holds, and the most one may ask for.
PAGE_VERSIONS: Final = 25
MOST_VERSIONS: Final = 100
#: The most tags answered of one table, the newest version's first; ``tags_cut`` counts the rest.
MOST_TAGS: Final = 100
#: A page's continuation: the oldest version answered, and the lakehouse's own token for the same page, if it gave one.
_PAGE: Final = re.compile(r"([1-9][0-9]{0,18})(?:~(.+))?")
#: Lance's name of an operation pylance reads no class for (compaction's rewrite, 15.0.0) names nothing.
_UNNAMED: Final = "BaseOperation"


class Provenance(StrEnum):
    """Whether the source says who wrote a version."""

    #: Each version names its writer, where the lakehouse recorded one.
    RECORDED = "recorded"
    #: The source keeps no record of who wrote what.
    NOT_KEPT = "not_kept"
    #: The lakehouse keeps one and did not answer it for this read.
    UNANSWERED = "unanswered"


class IndexWork(StrEnum):
    """What a version that changed the table's indexes alone did, which Lance names ``CreateIndex`` whichever it was."""

    BUILT = "built"
    DROPPED = "dropped"
    #: Built again over the rows written since, or brought up to date with them: the transaction tells the two not apart.
    RENEWED = "renewed"

    @classmethod
    def of(cls, new: int, removed: int) -> IndexWork | None:
        """By how many indexes the transaction adds and removes."""
        if not new:
            return cls.DROPPED if removed else None
        return cls.RENEWED if removed else cls.BUILT


class TableVersion(BaseModel):
    """One version of a table, as its manifest and, on a lakehouse, its record say."""

    version: int
    committed_at: AwareDatetime
    rows: int
    #: The rows it holds more than the version before it (fewer below 0); ``None`` for the first, and where cleanup
    #: removed the one before.
    gained: int | None = None
    #: What was done, by Lance's own name (``Append``, ``Delete``, ``CreateIndex``, ...); ``None`` where Lance names none.
    operation: str | None = None
    #: What was done to the indexes, where that is what the version did and it is told.
    indexes: IndexWork | None = None
    #: The principal the lakehouse verified, and the run and job its writer named; ``None`` where none is recorded.
    author: str | None = None
    run_id: str | None = None
    job: str | None = None


class TableTag(BaseModel):
    """A name someone gave a version of the table."""

    name: str
    version: int


class TableHistory(BaseModel):
    """A page of a table's versions, newest first, and its tags."""

    table: str
    versions: list[TableVersion]
    #: The versions of the page that Lance cannot read, newest first: a manifest damaged or cut short, or a newer Lance's.
    unreadable: list[int] = Field(default_factory=list)
    #: What the next page is asked for by, or ``None`` at the oldest version the table holds.
    next_page: str | None = None
    tags: list[TableTag] = Field(default_factory=list)
    tags_cut: int = 0
    provenance: Provenance


class Unmatched(StrEnum):
    """Why a table is read at a version that was not its current one at the moment the dataset is read as of."""

    #: The table was first written later: it is read at its first version.
    LATER = "later"
    #: Versions around that moment were removed by cleanup, or cannot be read: it is read at the nearest one the table still holds.
    REMOVED = "removed"


class AsOf(BaseModel):
    """The moment a dataset is read as of: the version of one table that names it, and the tables no version fits."""

    table: str
    version: int
    committed_at: AwareDatetime
    #: The tag the version was named by.
    tag: str | None = None
    unmatched: dict[str, Unmatched] = Field(default_factory=dict)


class AskedVersion(BaseModel):
    """One version of one table as an address names it: ``<table>@<version>@<commit time>``, or ``<table>@<tag>``."""

    model_config = ConfigDict(frozen=True)

    table: str
    at: TableAt | None = None
    tag: str | None = None

    @classmethod
    def parse(cls, written: str) -> AskedVersion:
        """The version ``written`` names. A tag holds no ``@`` (Lance refuses one), so the two forms never meet.

        Raises:
            UnprocessableError: It is neither form, or names a table no catalog reads as one.
        """
        head, _, tag = written.rpartition("@")
        table, _, number = head.rpartition("@")
        try:
            if table and VERSION_WRITTEN.fullmatch(f"{number}@{tag}"):
                check_segments([table], "$")
                return cls(table=table, at=TableAt.parse(f"{number}@{tag}"))
            check_segments([head], "$")
        except ValueError as exc:
            raise UnprocessableError(f"asof={written!r}: {exc}") from exc
        if not tag:
            raise UnprocessableError(f"asof={written!r}: a version is written <table>@<version>@<its commit time in UTC>, or <table>@<tag>")
        return cls(table=head, tag=tag)


def _opened(handle: DatasetHandle, table: str) -> lance.LanceDataset:
    """``table`` at its latest version; one the dataset is held without is asked for all the same, for what keeps it from
    being read to be the answer."""
    if table not in handle.descriptor.tables and table not in handle.descriptor.unreadable:
        raise NotFoundError(f"dataset {handle.id!r} holds no table {table!r}")
    unmeasured()  # Versions are read from their manifests, whose bytes nothing tells.
    return handle.dataset(table)


class _Tagged(BaseModel):
    """What a tag names: a version of the table, or of a branch of it, which is no version of the history read here."""

    version: int
    branch: str | None = None


def _tags(ds: lance.LanceDataset) -> dict[str, _Tagged]:
    return {name: _Tagged.model_validate(tag) for name, tag in bounded(ds.tags.list).items()}


def _listed(ds: lance.LanceDataset, offset: int, limit: int) -> tuple[list[Any], list[int]]:
    """The ``limit`` versions after the newest ``offset``, newest first, and the numbers among them of those Lance cannot
    read: one such fails the listing of all, so they are then read one at a time (measured 2026-12-26 on pylance 15.0.0,
    a manifest cut short, emptied or overwritten, which the listing of numbers alone does not read)."""
    try:
        return list(bounded(lambda: ds.versions(offset=offset, limit=limit, descending=True))), []
    except (OSError, ValueError, RuntimeError) as exc:
        if unreadable(exc) is None:
            raise
    numbers = sorted((int(ref["version"]) for ref in bounded(ds.version_refs)), reverse=True)[offset : offset + limit]
    read: list[Any] = []
    lost: list[int] = []
    for i, number in enumerate(numbers):
        try:
            read += bounded(lambda at=offset + i: ds.versions(offset=at, limit=1, descending=True))
        except (OSError, ValueError, RuntimeError) as exc:
            if unreadable(exc) is None:
                raise
            lost.append(number)
    return read, lost


def table_history(handle: DatasetHandle, caller: LakehouseCaller, table: str, *, limit: int = PAGE_VERSIONS, page: str | None = None) -> TableHistory:
    """``table``'s versions below ``page``'s, newest first, and its tags, as the caller's own open of it reads them.

    Raises:
        NotFoundError: The dataset holds no such table.
        UnprocessableError: ``page`` is no token this answered.
    """
    ds = _opened(handle, table)
    asked = _PAGE.fullmatch(page) if page is not None else None
    if page is not None and asked is None:
        raise UnprocessableError(f"page={page!r} is no continuation of a table's versions")
    offset = 0
    if asked is not None:
        # The versions are numbered in the order they were committed, so what is above the page stays above it, whatever
        # was written since: the page is found by its version, never by a count taken earlier.
        offset = sum(1 for ref in bounded(ds.version_refs) if int(ref["version"]) >= int(asked[1]))
    # One more than the page: what its oldest gained is told from the one below it.
    listed, lost = _listed(ds, offset, limit + 1)
    numbers = sorted([*(int(entry["version"]) for entry in listed), *lost], reverse=True)
    more = len(numbers) > limit
    shown = numbers[:limit]
    said = _said_by_lakehouse(handle, caller, table, limit=limit, token=asked[2] if asked is not None else None)
    versions: list[TableVersion] = []
    for i, entry in enumerate(listed):
        if int(entry["version"]) not in shown:
            continue
        version, rows = int(entry["version"]), int(entry["metadata"]["total_rows"])
        below = listed[i + 1] if i + 1 < len(listed) else None
        adjoins = below is not None and int(below["version"]) == version - 1
        record = said.rows.get(version, _Record(version=version))
        did = record if said.provenance is Provenance.RECORDED else _transacted(ds, version)
        versions.append(
            TableVersion(
                version=version,
                # Lance answers a naive datetime in the process's local time, as `introspect.committed_at` reads it.
                committed_at=entry["timestamp"].astimezone(UTC),
                rows=rows,
                gained=rows - int(below["metadata"]["total_rows"]) if below is not None and adjoins else None,
                operation=did.operation,
                indexes=IndexWork.of(did.new_indices, did.removed_indices),
                author=record.author,
                run_id=record.run_id,
                job=record.job,
            )
        )
    tags = sorted(((name, tag.version) for name, tag in _tags(ds).items() if tag.branch is None), key=lambda tag: (-tag[1], tag[0]))
    return TableHistory(
        table=table,
        versions=versions,
        unreadable=[version for version in lost if version in shown],
        next_page=f"{shown[-1]}{f'~{said.token}' if said.token else ''}" if more else None,
        tags=[TableTag(name=name, version=version) for name, version in tags[:MOST_TAGS]],
        tags_cut=max(0, len(tags) - MOST_TAGS),
        provenance=said.provenance,
    )


def _transacted(ds: lance.LanceDataset, version: int) -> _Record:
    """What committed ``version``, by its transaction: Lance's own name of the operation, and the indexes it added and
    removed; nothing where the transaction cannot be read, or names none."""
    try:
        transaction = bounded(lambda: ds.read_transaction(version))
    except (OSError, ValueError, NotImplementedError):
        transaction = None
    operation = None if transaction is None else transaction.operation
    if operation is None or type(operation).__name__ == _UNNAMED:
        return _Record(version=version)
    if isinstance(operation, lance.LanceOperation.CreateIndex):
        new, removed = len(operation.new_indices), len(operation.removed_indices)
        return _Record(version=version, operation="CreateIndex", new_indices=new, removed_indices=removed)
    return _Record(version=version, operation=type(operation).__name__)


class _Record(BaseModel):
    """What the lakehouse's commit log says of one version (`docs/sjobod/catalog-openapi.json`, HistoryRow,
    whose details of an operation hold a list as its length), or the version's own transaction."""

    version: int
    operation: str | None = None
    #: How many indexes it added and removed, where its operation holds any.
    new_indices: int = 0
    removed_indices: int = 0
    author: str | None = None
    run_id: str | None = None
    job: str | None = None


class _Log(BaseModel):
    """A page of it (TableHistory)."""

    versions: list[_Record]
    page_token: str | None = None


class _Said(BaseModel):
    provenance: Provenance
    rows: dict[int, _Record] = Field(default_factory=dict)
    token: str | None = None


def _said_by_lakehouse(handle: DatasetHandle, caller: LakehouseCaller, table: str, *, limit: int, token: str | None) -> _Said:
    """Who wrote each version of a page, from the lakehouse's own commit log, asked on the token the dataset is read with
    (`workbench.sources.connect_source`). A log that is not answered names nobody and fails no list: the versions are
    the table's own, read already."""
    source = handle.source
    if not isinstance(source, SjobodSource) or source.uri is None:
        return _Said(provenance=Provenance.NOT_KEPT)
    bearer = caller.service if source.identity is SourceIdentity.SERVICE else caller.token
    params = {"limit": str(limit), "delimiter": source.delimiter, **({"page_token": token} if token is not None else {})}
    identifier = quote(source.delimiter.join(handle.table_id(table)), safe="")
    try:
        with httpx.Client(follow_redirects=False) as http:
            answer = request_within(
                http,
                "GET",
                f"{source.uri.rstrip('/')}/management/v1/table/{identifier}/history",
                seconds=CALL_TIMEOUT_S,
                params=params,
                headers={} if bearer is None else {"Authorization": f"Bearer {bearer()}"},
            )
        answer.raise_for_status()
        log = _Log.model_validate_json(answer.content)
    except (httpx.HTTPError, MalformedError):
        logger.warning("the lakehouse did not answer who wrote %s/%s", handle.id, table, exc_info=True)
        return _Said(provenance=Provenance.UNANSWERED)
    return _Said(provenance=Provenance.RECORDED, rows={row.version: row for row in log.versions}, token=log.page_token)


def as_of(handle: DatasetHandle, written: str) -> tuple[ReadAt, AsOf]:
    """Every table of ``handle``'s dataset at the version current when the one ``written`` names was committed.

    Raises:
        UnprocessableError: ``written`` names no version.
        NotFoundError: The dataset holds no such table.
        VersionGoneError: The table holds no such version, or no tag of that name.
    """
    asked = AskedVersion.parse(written)
    ds = _opened(handle, asked.table)
    if asked.at is not None:
        at = TableAt.of(checkout(ds, asked.table, asked.at))
    else:
        tagged = _tags(ds).get(asked.tag or "")
        if tagged is None or tagged.branch is not None:
            raise VersionGoneError(asked.table, None, tag=asked.tag, branch=None if tagged is None else tagged.branch)
        at = TableAt.of(bounded(lambda: ds.checkout_version(tagged.version)))

    def resolve(name: str) -> tuple[TableAt, Unmatched | None]:
        return _current_at(handle.dataset(name), at)

    others = [name for name in sorted(handle.descriptor.tables) if name != asked.table]
    with ThreadPoolExecutor(max_workers=TABLES_AT_ONCE, thread_name_prefix="as-of") as pool:
        found = list(pool.map(_in_this_context(resolve), others))
    versions = {asked.table: at, **{name: version for name, (version, _) in zip(others, found, strict=True)}}
    for name, version in versions.items():
        opened(handle.qualified_table(name), version.version)  # The version answered, not the latest it was found from.
    unmatched = {name: why for name, (_, why) in zip(others, found, strict=True) if why is not None}
    return ReadAt(versions=versions), AsOf(table=asked.table, version=at.version, committed_at=at.committed_at, tag=asked.tag, unmatched=unmatched)


def _in_this_context[A, T](call: Callable[[A], T]) -> Callable[[A], T]:
    """``call``, each run of it in a copy of the caller's context (its trace, its token), as a pool's threads have none."""
    contexts = contextvars.copy_context()
    return lambda given: contexts.copy().run(call, given)


def _current_at(ds: lance.LanceDataset, moment: TableAt) -> tuple[TableAt, Unmatched | None]:
    """The version ``ds``'s table was at when ``moment`` was committed, or the nearest it still holds and why.

    Found by halving over the versions' numbers, which one listing answers with no manifest read, so a table of a
    thousand versions reads about ten manifests rather than all of them."""

    def at(i: int) -> TableAt:
        return TableAt.of(bounded(lambda: ds.checkout_version(numbers[i])))

    latest = TableAt.of(ds)
    if latest.committed_at <= moment.committed_at:
        return latest, None
    numbers = [int(ref["version"]) for ref in bounded(ds.version_refs)]

    # `low` was committed by then and `high` was not; the latest is known not to have been.
    low, high = -1, len(numbers) - 1
    while high - low > 1:
        middle = (low + high) // 2
        try:
            found = at(middle)
        except (OSError, ValueError) as exc:
            if unreadable(exc) is None:
                raise
            # When it was committed nothing says: the nearest that can be read stands in for it, as for one removed.
            del numbers[middle]
            high -= 1
            continue
        if found.committed_at <= moment.committed_at:
            low = middle
        else:
            high = middle
    if low < 0:
        # Its oldest came later: the table's first, or the first cleanup left it.
        return at(0), Unmatched.LATER if numbers[0] == 1 else Unmatched.REMOVED
    # Versions are numbered without a gap, so one after it that is missing may have been the current one.
    return at(low), None if numbers[low + 1] == numbers[low] + 1 else Unmatched.REMOVED


__all__ = [
    "MOST_VERSIONS",
    "PAGE_VERSIONS",
    "AsOf",
    "AskedVersion",
    "Provenance",
    "TableHistory",
    "TableTag",
    "TableVersion",
    "Unmatched",
    "as_of",
    "table_history",
]
