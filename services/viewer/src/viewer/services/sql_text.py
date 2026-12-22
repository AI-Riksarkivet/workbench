"""What the viewer reads of a person's SQL before the engine does (`viewer.services.sql_query`): its words, outside its
strings and comments.

The engine parses and plans the statement; nothing here decides what it means. Three questions are asked of the words:
which statement it is (:func:`refuse_other_statements`), since lance-csr runs an ``EXPLAIN`` and a ``DESCRIBE`` too,
whose answers name store paths; which of the dataset's tables it may name (:func:`named_tables`), which are all that is
opened for it; and whether it states an order (:func:`states_an_order`). A misreading of the first refuses a statement,
of the second leaves a table unopened (it is then as if absent), and of the third orders rows that had an order.
"""

from __future__ import annotations

from collections.abc import Iterable, Iterator
from itertools import pairwise
from typing import Final

from pydantic import BaseModel, ConfigDict

from workbench.exceptions import UnprocessableError


#: The most characters one statement holds.
MAX_SQL_CHARS: Final = 10_000
#: The words a read begins with. ``FROM chunks SELECT title`` is a read to the engine's parser too.
_READS: Final = frozenset({"SELECT", "WITH", "VALUES", "FROM"})


class SqlPlace(BaseModel):
    """A stretch of the text as an editor counts it: a line and a column from 1, and how many characters."""

    model_config = ConfigDict(frozen=True)

    line: int
    column: int
    length: int = 1


class QueryRefused(UnprocessableError):
    """The statement is not run, or was stopped, and why: ``reason`` names which rule or bound, ``at`` the place in the
    text where one is known."""

    problem_type = "about:blank#query-refused"

    def __init__(self, reason: str, detail: str, *, at: SqlPlace | None = None) -> None:
        self.reason = reason
        super().__init__(detail, extensions={"reason": reason, **({"at": at.model_dump()} if at is not None else {})})


class _Word(BaseModel):
    """A word, a quoted name (without its quotes) or a single other character, where it stands, and in how many
    parentheses."""

    model_config = ConfigDict(frozen=True)

    text: str
    start: int
    end: int
    depth: int
    quoted: bool = False


def _after_quote(sql: str, start: int) -> int:
    """Where the string or quoted name opened at ``start`` ends: past its closing quote, a doubled one standing for
    itself; the text's end where it is never closed."""
    quote, at = sql[start], start + 1
    while (found := sql.find(quote, at)) >= 0:
        if sql.startswith(quote, found + 1):
            at = found + 2
        else:
            return found + 1
    return len(sql)


def _after_comment(sql: str, start: int) -> int:
    """Where the block comment opened at ``start`` ends, those nested in it closed first, as the engine's parser reads
    them (measured on lance-csr 0.20.0: a statement after ``/* /* */ SELECT 1 */`` is the one that runs)."""
    depth, at = 0, start
    while at < len(sql):
        if sql.startswith("/*", at):
            depth, at = depth + 1, at + 2
        elif sql.startswith("*/", at):
            depth, at = depth - 1, at + 2
            if depth == 0:
                return at
        else:
            at += 1
    return len(sql)


def _words(sql: str) -> Iterator[_Word]:
    at = depth = 0
    while at < len(sql):
        char, start = sql[at], at
        if char.isspace():
            at += 1
        elif sql.startswith("--", at):
            end = sql.find("\n", at)
            at = len(sql) if end < 0 else end
        elif sql.startswith("/*", at):
            at = _after_comment(sql, at)
        elif char == "'":
            at = _after_quote(sql, at)
            yield _Word(text="'", start=start, end=at, depth=depth)
        elif char in '"`':
            at = _after_quote(sql, at)
            yield _Word(text=sql[start + 1 : max(start + 1, at - 1)].replace(char * 2, char), start=start, end=at, depth=depth, quoted=True)
        elif char.isalnum() or char == "_":
            while at < len(sql) and (sql[at].isalnum() or sql[at] in "_$"):
                at += 1
            yield _Word(text=sql[start:at], start=start, end=at, depth=depth)
        else:
            at += 1
            depth = max(0, depth + {"(": 1, ")": -1}.get(char, 0))
            yield _Word(text=char, start=start, end=at, depth=depth)


def place(sql: str, start: int, length: int) -> SqlPlace:
    """The ``length`` characters of ``sql`` from ``start``, as an editor counts them."""
    before = sql[:start]
    return SqlPlace(line=before.count("\n") + 1, column=start - (before.rfind("\n") + 1) + 1, length=max(1, length))


def find_name(sql: str, name: str) -> SqlPlace | None:
    """Where ``sql`` first names ``name``, whatever its case."""
    for word in _words(sql):
        if word.text.casefold() == name.casefold():
            return place(sql, word.start, word.end - word.start)
    return None


def refuse_other_statements(sql: str) -> None:
    """Refuse a statement that is not a read of rows.

    The engine refuses every write at planning; this refuses it by name before a table is opened, and with it what the
    engine would run: an ``EXPLAIN``, whose plan names where a table is stored, and a ``DESCRIBE``.

    Raises:
        QueryRefused: The text holds no statement, or one that begins with another word than a read's.
    """
    first = next((word for word in _words(sql) if word.text != "("), None)
    if first is None:
        raise QueryRefused("empty", "There is no statement to run.")
    if first.quoted or first.text.upper() not in _READS:
        raise QueryRefused(
            "statement",
            f"{first.text.upper()[:40]} is not run here: a query reads the dataset’s tables, and begins with SELECT or WITH.",
            at=place(sql, first.start, first.end - first.start),
        )


def named_tables(sql: str, tables: Iterable[str]) -> list[str]:
    """Those of ``tables`` the text names anywhere outside a string or a comment, whatever their case: every table the
    statement reads, and perhaps one that shares a column's name."""
    words = {word.text.casefold() for word in _words(sql)}
    return [table for table in tables if table.casefold() in words]


def states_an_order(sql: str) -> bool:
    """Whether the statement orders its rows itself: an ``ORDER BY`` outside every parenthesis, or, in a statement that is
    itself in parentheses, any."""
    words = [word for word in _words(sql) if not word.quoted]
    wrapped = bool(words) and words[0].text == "("
    return any(word.text.upper() == "ORDER" and after.text.upper() == "BY" and (wrapped or word.depth == 0) for word, after in pairwise(words))


def at_most(sql: str, rows: int) -> str | None:
    """``sql`` asking for no more than ``rows`` rows: its own last ``LIMIT`` lowered, or one added at its end; ``None`` where
    it already asks for no more, or counts its rows in another way (an ``OFFSET`` after its limit, a ``FETCH``).

    Added to the statement and never put around it: the engine drops an ``ORDER BY`` that stands inside another query
    (measured on lance-csr 0.20.0: ``SELECT * FROM (SELECT n FROM t ORDER BY n DESC) LIMIT 5`` answered the first rows).
    """
    words = [word for word in _words(sql) if word.text != ";" or word.quoted]
    outer = [word.text.upper() if not word.quoted else "" for word in words if word.depth == 0]
    if "FETCH" in outer or "OFFSET" in outer:
        return None
    if "LIMIT" not in outer:
        return f"{sql[: words[-1].end]}\nLIMIT {rows}" if words else None
    limit = words[-1]
    if words[-2].text.upper() != "LIMIT" or not limit.text.isdecimal() or int(limit.text) <= rows:
        return None
    return f"{sql[: limit.start]}{rows}"


__all__ = ["MAX_SQL_CHARS", "QueryRefused", "SqlPlace", "at_most", "find_name", "named_tables", "place", "refuse_other_statements", "states_an_order"]
