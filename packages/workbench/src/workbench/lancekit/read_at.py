"""The versions one read of a dataset is made at: ``at=<table>@<version>@<commit time>``, once for each table, on every door
that reads a described dataset (`docs/design/data-path.md` §6).

A dataset's page reads every table at the version its facts named when it opened, until its reader asks for newer ones
(the status bar's Refresh), so its panels show one moment of the data. Each read names them on its query string, which
is the answer's identity to a browser (its cache key) and to the pod (`workbench.lancekit.answers` keys an answer by
the versions it read): a header would leave a media element, which sends none, and a URL a browser keeps, outside it.
A version is Lance's own name for a table's snapshot (`lance_docs/lance/format/table/index.md` § Manifest: each version is
an immutable manifest) and what a namespace describes a table at (`lance_docs/ns_catalog/spec.yaml` §
DescribeTableRequest.version), and its commit time says of which table (:class:`workbench.lancekit.introspect.TableAt`): one
dropped and made again under its name counts its versions from 1 again. Both are the manifest's own facts, so a read
names nothing the workbench made up.

A read naming none reads each table at its latest (an outside client's, and a service's own reads); one naming any must
name every table it opens (`workbench.lancekit.registry.PinnedHandle`).
"""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, Annotated, Final

import lance
from fastapi import Query
from pydantic import AfterValidator, BaseModel, ConfigDict, Field

from workbench.exceptions import DomainError, UnprocessableError
from workbench.lancekit.catalog import DATA_SOURCE, answer_of, begun, bounded
from workbench.lancekit.introspect import VERSION_WRITTEN, TableAt
from workbench.lancekit.unreadable import naming_unreadable, unreadable
from workbench.source_names import check_segments


if TYPE_CHECKING:
    from concurrent.futures import Future


#: The most tables one read may name: a dataset's tables are a handful (the demo's page corpus has eight).
MOST_TABLES: Final = 64

#: One version of one table as a door takes it on a field or a query of its own (:attr:`TableAt.written`), refused 422
#: where it is not one.
VersionAt = Annotated[
    str,
    Field(pattern=f"^{VERSION_WRITTEN.pattern}$", description="A version of the table, as `<version>@<commit time>`, as its facts name it."),
    AfterValidator(lambda written: TableAt.parse(written).written),
]

#: The query a door takes the versions on: ``at=<table>@<version>@<commit time>``, repeated.
AtParam = Annotated[
    list[str] | None,
    Query(
        max_length=MOST_TABLES,
        description=(
            "Each table the read opens at a version, as `<table>@<version>@<commit time>` (its facts' `version` and `committed_at`), repeated; "
            "none reads each at its latest."
        ),
    ),
]


class ReadAt(BaseModel):
    """The version a read opens each table it names at."""

    model_config = ConfigDict(frozen=True)

    versions: dict[str, TableAt]

    @classmethod
    def parse(cls, values: list[str] | None) -> ReadAt | None:
        """The versions ``values`` name, or ``None`` where they name none.

        Raises:
            UnprocessableError: A value that is no ``<table>@<version>@<commit time>``, a version outside 1 to
                2^63-1, a table name no catalog reads as one, or a table named twice.
        """
        if not values:
            return None
        versions: dict[str, TableAt] = {}
        for value in values:
            # A table's name may hold an "@", a version never more than the one between its two parts.
            table, *version = value.rsplit("@", 2)
            try:
                at = TableAt.parse("@".join(version))
                check_segments([table], "$")
            except ValueError as exc:
                raise UnprocessableError(f"at={value!r}: {exc}") from exc
            if table in versions:
                raise UnprocessableError(f"at= names the table {table!r} twice")
            versions[table] = at
        return cls(versions=versions)


#: Why a version is gone where the table at its name is another one now.
MADE_AGAIN: Final = "the table was made again"
#: Why an older version is gone where its manifest is there and Lance cannot read it.
UNREADABLE: Final = "the file that describes it is damaged, or was written by a newer version of Lance"


class VersionGoneError(DomainError):
    """The versions a read names are not the dataset's any more: a version cleanup removed (`lance_docs/lance/guide/
    read_and_write.md` § Cleanup old versions: "time travel queries to those versions are no longer possible"), a table
    dropped or made again under its name, one the dataset's description names now that the versions predate (``version``
    None), one whose file is damaged, or a tag that names no version of the table's own (``tag``): one it no longer has, or
    one of a ``branch`` of it. None can be read by asking again, so 410: the page reads the dataset again at its latest
    versions."""

    status_code = HTTPStatus.GONE
    title = "Gone"
    problem_type = "about:blank#version-gone"

    def __init__(self, table: str, version: int | None, why: str = "cleanup removed it", *, tag: str | None = None, branch: str | None = None) -> None:
        if tag is not None and branch is not None:
            super().__init__(
                f"the tag {tag!r} of table {table!r} names a version of the branch {branch!r}, which is not shown here",
                extensions={"table": table, "tag": tag, "branch": branch},
            )
            return
        if tag is not None:
            super().__init__(
                f"table {table!r} has no tag {tag!r} any more. Refresh reads the dataset at its latest versions",
                extensions={"table": table, "tag": tag},
            )
            return
        if version is None:
            super().__init__(
                f"the versions this read names predate table {table!r}, which the dataset's description names now. "
                "Refresh reads the dataset at its latest versions",
                extensions={"table": table},
            )
            return
        if why == UNREADABLE:
            super().__init__(
                f"version {version} of table {table!r} cannot be read: {why}. Refresh reads the dataset at its latest versions",
                extensions={"table": table, "version": version, "unreadable": True},
            )
            return
        super().__init__(
            f"table {table!r} holds no version {version} any more: {why}. Refresh reads the dataset at its latest versions",
            extensions={"table": table, "version": version},
        )


def checkout(ds: lance.LanceDataset, table: str, at: TableAt) -> lance.LanceDataset:
    """``ds``'s table at ``at``: ``ds`` itself where it is at that version, else a copy, never ``ds`` moved, so a reader
    holding ``ds`` is not moved with it. ``ds`` is an open known to be of the table as it is now. A catalog call (a
    lakehouse's DescribeTableVersion), bounded as every other (:func:`workbench.lancekit.catalog.bounded`).

    Raises:
        CallTimeoutError: The catalog or the store did not answer in time (503).
        VersionGoneError: The table holds no such version any more: cleanup removed it, or the table was made again and
            its version of that number, if it has one, is another table's.
        TableUnreadableError: The version is the table's newest, and Lance cannot read it.
    """
    return ds if TableAt.of(ds) == at else checked_out(ds, table, at, begun(lambda: ds.checkout_version(at.version)))


def checked_out(ds: lance.LanceDataset, table: str, at: TableAt, asked: Future[lance.LanceDataset]) -> lance.LanceDataset:
    """What ``asked``, the checkout of ``ds`` at ``at`` under way (:func:`workbench.lancekit.catalog.begun`), answers, refused as
    :func:`checkout` refuses it."""
    with naming_unreadable(table):
        try:
            opened = answer_of(asked, who=DATA_SOURCE)
        except (OSError, ValueError) as exc:
            if (why := version_failure(ds, table, at.version, exc)) is not None:
                raise why from exc
            raise
    require_version(opened, table, at)
    return opened


def require_version(ds: lance.LanceDataset, table: str, at: TableAt) -> None:
    """Refuse ``ds``, ``table`` opened at the number of ``at``, unless it is that version.

    Raises:
        VersionGoneError: The version of that number was committed at another time: the table was made again.
    """
    if TableAt.of(ds) != at:
        raise VersionGoneError(table, at.version, MADE_AGAIN)


def version_failure(ds: lance.LanceDataset, table: str, version: int, failed: Exception) -> VersionGoneError | None:
    """Why an open of ``table`` at ``version`` failed as ``failed``, where the version is why, judged from the latest version the table
    holds now, asked of ``ds`` (an open of it at any version) once an open failed.

    Only the latest version's number is asked (``latest_version``): under managed versioning the catalog's
    ListTableVersions, else the store's listing of ``_versions/``. It reads no manifest, so it is answered beside a newest
    version Lance cannot read (measured 2026-12-23 on pylance 15.0.0, a manifest cut short, overwritten or of a newer
    Lance, where ``versions(limit=1)`` reads that manifest and fails). Bounded as every catalog call, so a listing that
    does not answer is a 503 (:class:`workbench.lancekit.catalog.CallTimeoutError`). Nothing hangs on pylance's wording,
    which differs by path (a directory catalog's "was not found", a lakehouse's ``ValueError`` "Not found:
    …/_versions/<n>.manifest", measured 2026-12-21 on pylance 15.0.0 against `tests.stand_in_lakehouse`).

    Returns:
        A :class:`VersionGoneError`: where ``version`` is past the latest the table holds, the table was made again (a
        version named with its commit time was read once); where it is below the latest, Lance cannot read its
        manifest where ``failed`` says so, and else cleanup removed it (telling a store's passing failure apart would
        take every version's listing, and the 410 costs only a Refresh, which reads the latest); else ``None`` (the
        latest itself failed to open, or could not be asked), and the open's own failure stands.
    """
    try:
        latest = int(bounded(lambda: ds.latest_version))
    except (OSError, ValueError):  # Not asked: the open's own failure is what is reported.
        return None
    if version > latest:
        return VersionGoneError(table, version, MADE_AGAIN)
    if version == latest:
        return None
    return VersionGoneError(table, version, UNREADABLE) if unreadable(failed) is not None else VersionGoneError(table, version)


__all__ = ["MOST_TABLES", "AtParam", "ReadAt", "VersionAt", "VersionGoneError", "checkout", "require_version", "version_failure"]
