"""What the viewer reads of a person's query before the engine does (`viewer.services.queries`): its words, outside its
strings and comments, in either language a dataset is asked in.

The engine parses and plans the statement; nothing here decides what it means. Asked of the words are the values it waits
for (:func:`parameters`), whether it states an order (:func:`states_an_order`) and how many rows it asks for
(:func:`at_most`); and of SQL also which statement it is (:func:`refuse_other_statements`), since lance-csr runs an
``EXPLAIN`` and a ``DESCRIBE`` too, whose answers name store paths, and which of the dataset's tables it may name
(:func:`named_tables`), which are all that is opened for it. A misreading refuses a statement, leaves a table unopened (it
is then as if absent), or orders rows that had an order.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Iterator, Mapping
from enum import StrEnum
from itertools import pairwise
from typing import Annotated, Final, Literal, cast

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter

from workbench.exceptions import UnprocessableError


#: The most characters one statement holds.
MAX_QUERY_CHARS: Final = 10_000
#: The words a read of SQL begins with. ``FROM chunks SELECT title`` is a read to the engine's parser too.
_READS: Final = frozenset({"SELECT", "WITH", "VALUES", "FROM"})


class Language(StrEnum):
    """What a query is written in: SQL over the dataset's tables, Cypher over the graph its description declares."""

    SQL = "sql"
    CYPHER = "cypher"


class Place(BaseModel):
    """A stretch of the text as an editor counts it: a line and a column from 1, and how many characters."""

    model_config = ConfigDict(frozen=True)

    line: int
    column: int
    length: int = 1


class QueryRefused(UnprocessableError):
    """The statement is not run, or was stopped, and why: ``reason`` names which rule or bound, ``at`` the place in the
    text where one is known."""

    problem_type = "about:blank#query-refused"

    def __init__(self, reason: str, detail: str, *, at: Place | None = None) -> None:
        self.reason = reason
        super().__init__(
            detail,
            extensions={"reason": reason, **({"at": at.model_dump()} if at is not None else {})},
        )


type _Kind = Literal["comment", "string", "name", "parameter", "word", "mark"]


class Word(BaseModel):
    """A word, a quoted name (without its quotes), a parameter (without its ``$``), a string, or a single other character:
    where it stands, in how many brackets, and whether it follows a dot."""

    model_config = ConfigDict(frozen=True)

    kind: _Kind
    text: str
    start: int
    end: int
    depth: int
    member: bool

    def is_(self, keyword: str) -> bool:
        """Whether it is the language's own ``keyword``, and no name spelled alike."""
        return self.kind == "word" and not self.member and self.text.upper() == keyword

    def at(self, text: str) -> Place:
        """Where it stands in ``text``, which it is a word of."""
        return place(text, self.start, self.end - self.start)


#: What stands in a statement, as lance-csr 0.20.0 reads it (measured 2026-12-23): a string of Cypher takes either quote and
#: no escape in it; one of SQL doubles its quote, or stands between dollars. An unclosed one runs to the text's end.
_LEXEMES: Final = {
    Language.SQL: re.compile(
        r"""(?P<comment>--[^\n]*|/\*)
          | (?P<string>'(?:[^']|'')*(?:'|\Z) | \$(?P<tag>\w*)\$.*?(?:\$(?P=tag)\$|\Z))
          | (?P<name>"(?:[^"]|"")*(?:"|\Z) | `(?:[^`]|``)*(?:`|\Z))
          | (?P<parameter>\$\w+) | (?P<word>\w[\w$]*) | (?P<mark>\S)""",
        re.DOTALL | re.VERBOSE,
    ),
    Language.CYPHER: re.compile(
        r"""(?P<comment>//[^\n]* | /\*.*?(?:\*/|\Z))
          | (?P<string>'[^']*(?:'|\Z) | "[^"]*(?:"|\Z))
          | (?P<name>`(?:[^`]|``)*(?:`|\Z))
          | (?P<parameter>\$\w+) | (?P<word>\w+) | (?P<mark>\S)""",
        re.DOTALL | re.VERBOSE,
    ),
}
_DEEPER: Final = {"(": 1, "[": 1, "{": 1, ")": -1, "]": -1, "}": -1}
#: A character of a ``$name`` as lance-csr 0.20.0 takes one in either language (measured 2026-12-23): a vowel sign is one,
#: though a mark, and a virama or a combining diaeresis ends the name. Written for pydantic's regex: Python's has no such class.
NAMING: Final = r"[\p{Alphabetic}\p{N}_]"
_goes_on = TypeAdapter(Annotated[str, Field(pattern=f"^{NAMING}$")]).validator.isinstance_python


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


def _lexemes(text: str, language: Language) -> Iterator[Word]:
    at = depth = 0
    member = False
    while (found := _LEXEMES[language].search(text, at)) is not None:
        kind, (start, at) = cast("_Kind", found.lastgroup), found.span()
        if language is Language.SQL and found[0] == "/*":
            at = _after_comment(text, start)
        while kind == "parameter" and at < len(text) and _goes_on(text[at]):
            at += 1
        said = text[start:at]
        if kind == "name":
            said = said[1:-1].replace(said[0] * 2, said[0])
        elif kind == "parameter":
            said = said[1:]
        elif kind == "mark":
            depth = max(0, depth + _DEEPER.get(said, 0))
        yield Word(kind=kind, text=said, start=start, end=at, depth=depth, member=member)
        member = kind == "mark" and said == "."


def words(text: str, language: Language) -> list[Word]:
    """``text``'s words, outside its comments."""
    return [word for word in _lexemes(text, language) if word.kind != "comment"]


def without_comments(text: str, language: Language) -> str:
    """``text`` with its comments blank and every other character where it stood, which is what the engine is given:
    lance-csr 0.20.0 takes no comment in Cypher, and reads an apostrophe in one of SQL's as the start of a string."""
    parts, at = [], 0
    for word in _lexemes(text, language):
        if word.kind == "comment":
            parts += [text[at : word.start], re.sub(r"[^\n]", " ", word.text)]
            at = word.end
    return "".join([*parts, text[at:]])


def place(text: str, start: int, length: int) -> Place:
    """The ``length`` characters of ``text`` from ``start``, as an editor counts them."""
    before = text[:start]
    return Place(line=before.count("\n") + 1, column=start - (before.rfind("\n") + 1) + 1, length=max(1, length))


def named(said: list[Word], name: str) -> list[Word]:
    """Those of ``said`` that ``name`` stands for, whatever their case: ``name`` where it is asked for by itself, ``p.name``
    where it is asked of ``p``, ``.name`` whatever it is asked of, and ``AS name`` where it is given to something."""
    found = []
    for at, word in enumerate(said):
        if word.kind not in ("word", "name"):
            continue
        if word.member:
            written = [f".{word.text}", f"{said[at - 2].text}.{word.text}"]
        else:
            written = [f"AS {word.text}" if said[at - 1].is_("AS") else word.text]
        if name.casefold() in (one.casefold() for one in written):
            found.append(word)
    return found


def find_name(text: str, language: Language, name: str) -> Place | None:
    """Where ``text`` first names ``name``: as it is given, else asked of another."""
    said = words(text, language)
    found = named(said, name) or named(said, f".{name}")
    return found[0].at(text) if found else None


def parameters(text: str, language: Language) -> dict[str, Place]:
    """The ``$names`` ``text`` waits for values of, each where it first stands; the engine tells none apart by its case."""
    found: dict[str, tuple[str, Place]] = {}
    for word in words(text, language):
        if word.kind == "parameter":
            found.setdefault(word.text.casefold(), (word.text, word.at(text)))
    return dict(found.values())


#: What a name or a value follows in Cypher. In its place a word is a name, whatever it is spelled like, but for the two that
#: may stand before one there. ``CASE`` is left out: a name may be spelled so and stand right before the ``RETURN``.
_BEFORE_A_NAME: Final = frozenset({"AND", "AS", "BY", "CONTAINS", "ELSE", "IN", "MATCH", "OR", "RETURN", "THEN", "UNWIND", "WHEN", "WHERE", "WITH"})
_STILL_BEFORE_ONE: Final = frozenset({"DISTINCT", "NOT"})


def returns(said: list[Word]) -> list[int]:
    """Where the words of a Cypher statement hold its ``RETURN``, one in each part a ``UNION`` joins, and no name spelled
    alike: the engine keeps no word for itself, so a type, a variable or a column may be called any."""
    found, a_name_follows = [], False
    for at, word in enumerate(said):
        if word.is_("RETURN") and not a_name_follows:
            found.append(at)
        keyword = word.text.upper() if word.kind == "word" and not word.member else ""
        a_name_follows = (word.kind == "mark" and word.text not in ")]}") or keyword in _STILL_BEFORE_ONE or (keyword in _BEFORE_A_NAME and not a_name_follows)
    return found


def refuse_other_statements(text: str, language: Language) -> None:
    """Refuse a text that holds no statement, one of SQL that is not a read of rows, and one of Cypher that ends in its
    ``RETURN`` or its ``ORDER BY``.

    The engine refuses every write at planning, in both languages; this refuses SQL's by name before a table is opened, and
    with it what the engine would run: an ``EXPLAIN``, whose plan names where a table is stored, and a ``DESCRIBE``. Of
    Cypher the engine runs reads alone (its `docs/cypher.md`; ``EXPLAIN`` and ``PROFILE`` are no words of it), but takes
    those two with nothing after them where a space is, and answers rows of no columns, or a fault of its own (measured on
    lance-csr 0.20.0).

    Raises:
        QueryRefused: The text holds none, one of SQL that begins with another word than a read's, or an unfinished one.
    """
    said = [word for word in words(text, language) if word.kind != "mark" or word.text != ";"]
    first = next((word for word in said if word.kind != "mark" or word.text != "("), None)
    if first is None:
        raise QueryRefused("empty", "There is no statement to run.")
    if language is Language.SQL:
        if not any(first.is_(read) for read in _READS):
            raise QueryRefused(
                "statement",
                f"{first.text.upper()[:40]} is not run here: a query reads the dataset’s tables, and begins with SELECT or WITH.",
                at=first.at(text),
            )
    elif (returned := returns(said)) and all(word.is_("DISTINCT") for word in said[returned[-1] + 1 :]):
        raise QueryRefused("plan", "The query does not say what to answer: nothing follows its RETURN.", at=said[-1].at(text))
    elif len(said) > 1 and said[-2].is_("ORDER") and said[-1].is_("BY"):
        raise QueryRefused("plan", "The query does not say what to order its rows by: nothing follows its ORDER BY.", at=said[-1].at(text))


def named_tables(sql: str, tables: Iterable[str]) -> list[str]:
    """Those of ``tables`` the text names anywhere outside a string or a comment, whatever their case: every table the
    statement reads, and perhaps one that shares a column's name."""
    named = {word.text.casefold() for word in words(sql, Language.SQL) if word.kind in ("word", "name")}
    return [table for table in tables if table.casefold() in named]


#: What a ``UNION`` of Cypher's stands before, and a name spelled alike does not: the next part of the statement.
_NEXT_PART: Final = frozenset({"ALL", "MATCH", "OPTIONAL", "UNWIND", "WITH", "RETURN"})


def _after_the_return(said: list[Word]) -> list[Word]:
    """What follows a Cypher statement's ``RETURN``, the first in it; nothing in a union, where an order and a limit are its
    last part's alone (measured on lance-csr 0.20.0). A ``UNION`` before any ``RETURN`` or with no next part after it is a
    name."""
    returned = returns(said)
    if not returned or any(word.is_("UNION") and after.text.upper() in _NEXT_PART for word, after in pairwise(said[returned[0] :])):
        return []
    return said[returned[0] + 1 :]


def states_an_order(text: str, language: Language) -> bool:
    """Whether the statement orders its rows itself: an ``ORDER BY`` outside every bracket (in Cypher, of its ``RETURN``; in
    SQL, but for those the whole statement stands in, where no ``UNION`` outside them joins it to another)."""
    said = words(text, language)
    among = _after_the_return(said) if language is Language.CYPHER else said
    joined = [word.depth for word in said if word.is_("UNION") or word.is_("EXCEPT") or word.is_("INTERSECT")]
    whole = min([next((at for at, word in enumerate(said) if word.text != "("), 0), *joined])
    return any(word.is_("ORDER") and after.is_("BY") and word.depth <= whole for word, after in pairwise(among))


def columns_of(sql: str, names: Iterable[str], rows: int, values: Mapping[str, object]) -> str:
    """A statement that answers the columns ``names`` of what ``sql`` answers and no other, whose cells are then not read:
    asked of ``sql`` within brackets, each name quoted. ``sql`` is one the engine has planned by itself, so that nothing of
    it closes those brackets. It is asked for at most ``rows`` rows (:func:`at_most`), without which the engine drops an
    order that stands inside another query."""
    said = [word for word in words(sql, Language.SQL) if word.kind != "mark" or word.text != ";"]
    one = sql[: said[-1].end]
    named = ", ".join('"' + name.replace('"', '""') + '"' for name in names)
    return f"SELECT {named} FROM (\n{at_most(one, Language.SQL, rows, values) or one}\n)"


def _more(digits: str, rows: int) -> bool:
    """Whether a number written in ``digits`` is over ``rows``, however many of them there are."""
    said = digits.lstrip("0")
    return len(said) > len(str(rows)) or int(said or "0") > rows


def at_most(text: str, language: Language, rows: int, values: Mapping[str, object]) -> str | None:
    """``text`` asking for no more than ``rows`` rows: its own last ``LIMIT`` lowered, a number there or the one ``values``
    gives its ``$name`` (which may stand elsewhere too, and keeps its value there), or one added at its end; ``None`` where it
    already asks for no more, where SQL works its limit out, and in a union of Cypher's, whose last part alone it limits.

    Added to the statement and never put around it: the engine drops an ``ORDER BY`` that stands inside another query of SQL
    (measured on lance-csr 0.20.0: ``SELECT * FROM (SELECT n FROM t ORDER BY n DESC) LIMIT 5`` answered the first rows).
    """
    said = [word for word in words(text, language) if word.kind != "mark" or word.text != ";"]
    outer = [word for word in said if word.depth == 0]
    if language is Language.CYPHER:
        outer = _after_the_return(outer)
    if not outer:
        return None
    limits = [
        at
        for at, (word, count) in enumerate(pairwise(outer))
        if word.is_("LIMIT") and (count.kind == "parameter" or (count.kind == "word" and count.text.isdecimal()))
    ]
    if not limits:
        return None if language is Language.SQL and any(word.is_("LIMIT") for word in outer) else f"{text[: said[-1].end]}\nLIMIT {rows}"
    count, *after = outer[limits[-1] + 1 :]
    given = {name.casefold(): str(value) for name, value in values.items() if isinstance(value, int)}
    asked = given.get(count.text.casefold(), "") if count.kind == "parameter" else count.text
    worked_out = bool(after) and not (after[0].is_("OFFSET") or after[0].is_("SKIP"))
    if worked_out or not asked.isdecimal() or not _more(asked, rows):
        return None
    return f"{text[: count.start]}{rows}{text[count.end :]}"


__all__ = [
    "MAX_QUERY_CHARS",
    "NAMING",
    "Language",
    "Place",
    "QueryRefused",
    "Word",
    "at_most",
    "columns_of",
    "find_name",
    "named",
    "named_tables",
    "parameters",
    "place",
    "refuse_other_statements",
    "returns",
    "states_an_order",
    "without_comments",
    "words",
]
