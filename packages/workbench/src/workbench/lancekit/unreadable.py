"""Does a failed Lance open say that its table is one Lance cannot read, for as long as the table is what it is?

The question beside absence (`workbench.lancekit.absence`: the table is not there) and outage (`workbench.outage`: the
store did not answer). Here the store answered with the table's newest manifest and Lance refuses what it says: a newer
Lance wrote it, with a feature or a file format this one does not know (`lance_docs/lance/format/table/versioning.md` §
Feature Flags: a reader that meets a flag it does not know "should return an 'unsupported' error"), or the file is
damaged. Every open fails alike until somebody changes the table or the workbench, so a dataset holding such a table is
held as any other, and a person is told what may be done, never to wait.

JUDGED ON THE KIND LANCE PRINTS FIRST, since nothing else says it. MEASURED 2026-12-23 on pylance 15.0.0, on
manifests left so, through a path, a directory namespace and a REST one: the exception is a builtin of one
string, with no code, no cause and no note, and its TYPE tells the call that failed, not what was wrong (a first open
raises ``ValueError``, a held open moved to its latest version ``OSError``). The string begins with the kind of Lance's own
error:

    a feature flag it does not know        "Not supported: This dataset cannot be read by this version of Lance. ..."
    a file format it does not know         "Invalid user input: Unknown Lance storage version: 9.9, ..."
    a file cut short, or no manifest       "Encountered corrupt file <path>: Invalid format: ..."
    a message that does not parse          "LanceError(IO): failed to decode Protobuf message: ..."
    a footer naming a place past its end   "LanceError(IO): file size is too small, ..."

Two are kinds of their own. The other three share theirs with failures that pass, or with a caller's mistake, and are told
by the words after it. None of a store's own failures carries any of these (measured on a store in the process: a 403, a
500 and a 503, a connection refused, reset or never answered, a body cut off or replaced by a page of HTML; and a file the
process may not open), and anything not recognised reads as not one, so it stays a failure that may pass.
"""

from __future__ import annotations

import re
from collections.abc import Generator
from contextlib import contextmanager
from typing import ClassVar, Final

from workbench.exceptions import ConflictError


class TableUnreadableError(ConflictError):
    """A table whose newest version Lance cannot read for what it is: 409, since the table's own state is what stands in
    the way, and a read of it is refused until that changes."""

    problem_type = "about:blank#table-unreadable"
    #: What is wrong with it and what may be asked for, as a person reads it wherever the table is named.
    reason: ClassVar[str]

    def __init__(self, table: str, detail: str | None = None) -> None:
        super().__init__(detail or f"table {table!r} cannot be read: {self.reason}", extensions={"table": table})


class TableTooNewError(TableUnreadableError):
    """A newer Lance wrote it."""

    reason = (
        "it was written by a newer version of Lance than the workbench can read: "
        "ask for the workbench to be upgraded, or for the table to be made again by an older version"
    )


class TableDamagedError(TableUnreadableError):
    """Its newest manifest does not parse. Made again, not written over: an append and an overwrite both read the newest
    manifest first, and fail as an open does (measured on pylance 15.0.0)."""

    reason = "the file that describes its newest version is damaged or cut short: ask whoever writes the table to restore that file, or to make the table again"


#: How each begins: a store's own words, which a failure of it quotes, never read as Lance's.
_BEGINS: Final = (
    (TableTooNewError, re.compile(r"Not supported: |Invalid (user input: |input, )Unknown Lance storage version")),
    (
        TableDamagedError,
        re.compile(r"Encountered corrupt file |LanceError\(IO\): (failed to decode Protobuf message|file size is too small)"),
    ),
)


def refusal_for(reason: str) -> type[TableUnreadableError] | None:
    """The refusal whose words ``reason`` is, where a table is held apart for one."""
    return next((kind for kind, _begins in _BEGINS if kind.reason == reason), None)


def unreadable(exc: BaseException) -> type[TableUnreadableError] | None:
    """What Lance's failure ``exc`` says is wrong with the version it was asked for, where it is one that lasts."""
    return next((kind for kind, begins in _BEGINS if begins.match(str(exc))), None)


@contextmanager
def naming_unreadable(table: str) -> Generator[None]:
    """Raise what an open of ``table`` in the block failed on as the lasting refusal it is, where Lance says it is one.

    Raises:
        TableUnreadableError: Lance cannot read the table's newest version.
    """
    try:
        yield
    except (ValueError, OSError) as exc:
        if (kind := unreadable(exc)) is not None:
            raise kind(table) from exc
        raise


__all__ = ["TableDamagedError", "TableTooNewError", "TableUnreadableError", "naming_unreadable", "refusal_for", "unreadable"]
