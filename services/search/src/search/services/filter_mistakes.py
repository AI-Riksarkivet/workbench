"""Tell a filter that a person got wrong from a failure of the service, and say what is wrong with the filter.

Whose mistake it is follows from where a search fails, never from the words of the error. Lance plans a filter against the
table's columns before it reads a row (`lance_docs/lance/guide/scalar_indexing.md` § Verify Index Usage), so a filter it
cannot plan is wrong. One it can plan may still fail on a value a row holds, and Lance then says that it was applying the
filter. Any other failure is the service's: a file that is gone or damaged, or a store that is away. Told as the person's,
it would have them mend what was right, and no alert would count it.

The words of the error only choose the sentence that the person reads.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Callable, Generator, Mapping
from contextlib import contextmanager
from typing import Any, Final

import lance

from workbench.exceptions import DomainError, ValidationError


logger = logging.getLogger(__name__)

#: What Lance says where a filter it could plan fails on a row (pylance 15.0.0, lancedb 0.42.1).
_ON_A_ROW: Final = "Error applying filter expression to batch"

#: The most characters of a value, or of a piece of the filter, that a sentence repeats: a cell may hold a whole page.
_PIECE: Final = 60
#: The most characters of a name, which a person must be able to tell from another, and of Lance's own reason.
_WHOLE: Final = 140

#: What a column holds, by how its Arrow type's name starts, and how a filter writes one where a bare value would not do.
_KINDS: Final[tuple[tuple[tuple[str, ...], str, str | None], ...]] = (
    (("Timestamp",), "a date and time", "timestamp '2026-01-31 12:00:00'"),
    (("Date",), "a date", "date '2026-01-31'"),
    (("Time",), "a time of day", None),
    (("Int", "UInt"), "a whole number", None),
    (("Float", "Decimal"), "a number", None),
    (("Boolean",), "true or false", None),
    (("Utf8", "LargeUtf8", "Dictionary"), "text", "'like this'"),
    (("List", "LargeList", "FixedSizeList"), "a list", None),
)

#: What Lance's parser expects, as a person knows it.
_EXPECTED: Final = {"an expression": "a column or a value", ")": "AND, OR or a closing bracket"}

#: What a filter holds between quotes, where a bracket is none of its own.
_QUOTED: Final = re.compile(r"""'[^']*'|"[^"]*"|`[^`]*`""")

#: The layers Lance names before the reason itself: "Query Execution error: ", "Arrow error: ", "Error during planning: ".
_LAYERS: Final = re.compile(r"^(?:(?:Invalid user input|Not supported|[\w ]*[Ee]rror(?: during planning)?|LanceError\(\w+\)): )+")
#: The place in Lance's source, on the machine that built it, that follows a reason.
_SOURCE: Final = re.compile(r",? /\S+\.rs:\d+.*", re.DOTALL)


def _cut(text: str, most: int = _PIECE) -> str:
    """``text`` on one line, and at most ``most`` characters of it."""
    line = " ".join(text.split())
    return line if len(line) <= most else f"{line[:most]}…"


def _name(said: re.Match[str]) -> str:
    """The name Lance gives, whole: quoted, with its quotes doubled, where it is no plain word."""
    return _cut(next(group for group in said.groups() if group).replace('""', '"'), _WHOLE)


def _kind(arrow_type: str) -> tuple[str, str | None]:
    return next(((kind, written) for starts, kind, written in _KINDS if arrow_type.startswith(starts)), ("something else", None))


def _does_not_parse(said: re.Match[str]) -> str:
    expected, found = _EXPECTED.get(said[1], _cut(said[1])), said[2]
    return f"the filter ends too soon (expected {expected})" if found == "EOF" else f"the filter does not parse at {_cut(found)} (expected {expected})"


def _wrong_value(said: re.Match[str]) -> str:
    text, bare, arrow_type = said.groups()
    kind, written = _kind(arrow_type)
    value = _cut(bare) if text is None else f"'{_cut(text)}'"
    return f"the filter compares {value} with a column that holds {kind}" + (f", which a filter writes as {written}" if written else "")


def _wrong_cast(said: re.Match[str]) -> str:
    return f"the filter reads '{_cut(said[1])}' as {_kind(said[2])[0]}, which it is not"


#: What Lance says of a filter (pylance 15.0.0), and the sentence for it. The first that matches is used.
_SENTENCES: Final[tuple[tuple[re.Pattern[str], str | Callable[[re.Match[str]], str]], ...]] = tuple(
    (re.compile(said, re.DOTALL), told)
    for said, told in (
        (r'No field named (?:"((?:[^"]|"")+)"|([^\s"]+?))\.(?:\s|$)', lambda said: f"the filter names a column that is not there: {_name(said)}"),
        (r"Field (.+?) not found in struct", lambda said: f"the filter names a field that is not there: {_name(said)}"),
        (r"Cannot access field at argument", "the filter asks for a field of a column that has none"),
        (r"Invalid function '([^']+)'", lambda said: f"the filter calls a function that is not there: {_name(said)}"),
        (r"argument types '(\w+)\(", lambda said: f"the filter calls {_name(said)} with values it does not take"),
        (
            r"Unsupported (?:data )?type:? (?:Custom.*?value: \"([^\"]+)\"|'([^']+)'|(\w+))",
            lambda said: f"the filter names a type it cannot use: {_name(said)}",
        ),
        (r"Unterminated string literal", "a text in the filter has no closing quote"),
        (r"Expected close delimiter", "a column's name in the filter has no closing quote"),
        (r"sql parser error: Expected: (.+?), found: (.+?)(?: at Line: \d+, Column: \d+)?\)$", _does_not_parse),
        (r"recursion limit exceeded", "the filter has too many brackets inside one another"),
        (r"regex parse error:.*?error: ([^\n)]+)", lambda said: f"a pattern in the filter does not parse: {_cut(said[1], _WHOLE)}"),
        (r"Regular expression did not compile", "a pattern in the filter does not parse"),
        (r"Received literal \w+\((?:\"(.*?)\"|(.*?))\) and could not convert to literal of type '(.+?)'$", _wrong_value),
        (r"Cannot cast string '(.*?)' to value of (\w+) type", _wrong_cast),
        (r"Error parsing timestamp from '(.*?)': ", lambda said: f"the filter reads '{_cut(said[1])}' as a date and time, which it is not"),
        (r"Unable to cast to Date", "the filter reads a text as a date, which it is not"),
        (r"Divide by zero", "the filter divides by zero"),
        (r"does not return a boolean|logical boolean operation|IS DISTINCT FROM Boolean", "the filter is not a condition, true or false for each row"),
        (r"logical expression (?:Aggregate|Window)Function", "the filter asks for more than one row holds, such as a sum or a count"),
        (r"arithmetic expression|LIKE expression|comparison operation", "the filter puts together values of different kinds"),
        (r"(?:Expression '(.+?)'|Operator (\S+)) is not supported", lambda said: f"a filter cannot hold {_cut(said[1] or said[2])}"),
        (r"Placeholder\(\"(.+?)\"\)", lambda said: f"a filter cannot hold {_cut(said[1])}"),
    )
)


def _refusal(failed: Exception) -> ValidationError:
    """What the person is told of a filter that ``failed`` so."""
    logger.info("Lance refused a filter: %.500s", failed)
    said = _SOURCE.sub("", str(failed))
    for known, told in _SENTENCES:
        if (match := known.search(said)) is not None:
            return ValidationError(told if isinstance(told, str) else told(match))
    reason = _LAYERS.sub("", said.split(f"{_ON_A_ROW}: ")[-1])
    return ValidationError(f"the filter cannot be worked out: {_cut(reason, _WHOLE)}")


def _closes_too_soon(written: str) -> bool:
    """Whether ``written`` closes a bracket that it never opened. Lance reads a filter up to that bracket and leaves the
    rest unsaid (pylance 15.0.0), and in the brackets the service puts around it the filter would end there."""
    depth = 0
    for char in _QUOTED.sub("", written):
        depth += (char == "(") - (char == ")")
        if depth < 0:
            return True
    return False


def _unplanned(ds: lance.LanceDataset, where: str, ranking: Mapping[str, Any]) -> Exception | None:
    """Why Lance cannot plan ``where`` over ``ds``, or ``None`` where it can."""
    try:
        ds.scanner(
            filter=where,
            # With no column at all, Lance (pylance 15.0.0) plans an aggregate it cannot run, such as ``count(*) > 1``.
            columns=ds.schema.names[:1],
            use_scalar_index=False,
            prefilter=not ranking,
            disable_scoring_autoprojection=True,
            **ranking,
        ).explain_plan()
    except Exception as exc:
        return exc
    return None


def _require_planned(ds: lance.LanceDataset, where: str, written: str | None, ranking: Mapping[str, Any]) -> None:
    if written and _closes_too_soon(written):
        raise ValidationError("the filter closes a bracket that it never opened")
    if _unplanned(ds, where, ranking) is None:
        return
    # A plan reads the table's list of indexes where the session does not hold it, so a store that is away fails here too.
    if (away := _unplanned(ds, "true", ranking)) is not None:
        raise away
    # The person's own text is judged first: of the whole filter, Lance may name a bracket that the service wrote.
    for text in (written, where):
        if text and (refused := _unplanned(ds, text, ranking)) is not None:
            raise _refusal(refused) from refused


def _failure_on_a_row(ds: lance.LanceDataset, where: str) -> Exception | None:
    """How ``where`` fails on a row of ``ds``, or ``None`` where it does not."""
    try:
        ds.count_rows(where)
    except Exception as exc:
        return exc if _ON_A_ROW in str(exc) else None
    return None


@contextmanager
def mistakes_refused(
    ds: lance.LanceDataset, where: str | None, *, written: str | None = None, prefilter: bool = True, ranking: Mapping[str, Any] | None = None
) -> Generator[None]:
    """Search ``ds`` by the filter ``where``, and refuse it where the filter is what is wrong.

    ``written`` is the part of ``where`` that the person wrote. ``ranking`` is what a scan takes to rank by, for a filter
    that is applied to the hits of one ranking and so may name their score.

    Planning a filter reads no row: 0.4 ms over 1,000,000 rows in 500 fragments, and as much over 10,000,000 (pylance
    15.0.0, 2026-12-22).

    Raises:
        ValidationError: The filter cannot be planned, or it fails on a row. The detail says what is wrong with it.
    """
    if where is None:
        yield
        return
    _require_planned(ds, where, written, ranking or {})
    try:
        yield
    except DomainError:
        raise
    except Exception as exc:
        if _ON_A_ROW in str(exc):
            raise _refusal(exc) from exc
        # A filter applied to the hits of a ranking fails without those words, so the rows are asked.
        if not prefilter and (failed := _failure_on_a_row(ds, where)) is not None:
            raise _refusal(failed) from exc
        raise
