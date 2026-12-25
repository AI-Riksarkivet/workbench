"""Shared SQL-predicate composition — ONE quoting contract for every seam.

Predicates are *strings* across all three planes (pylance ``filter=``, the writer
seam's ``delete(predicate)``, and the lance-ns catalog REST wire), so this is pure
string rendering, not an expression tree (docs/LANCEDB_SDK_AUDIT.md §2 — the SDK's
``Expr`` would flatten back to a string at every one of those seams). Values are
escaped by doubling single quotes at render time; field names are trusted config
(descriptor bindings), never user input, and written in backticks, so that one that is
no plain word is read too (``lance_docs/lance/guide/read_and_write.md`` § Filter push-down).
"""

import re
from collections.abc import Sequence
from typing import Final

import pyarrow as pa


#: A number as SQL writes one.
_NUMBER: Final = re.compile(r"[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?")


#: A whole number as text; no longer than any a column holds.
_WHOLE: Final = re.compile(r"[+-]?\d{1,20}", re.ASCII)


def quote_literal(value: object) -> str:
    """Render a Python value as a SQL literal — strings quoted + escaped, numbers
    and booleans bare. The single injection boundary for interpolated values."""
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, int | float):
        return str(value)
    return "'" + str(value).replace("'", "''") + "'"


def eq(field: str, value: object) -> str:
    """``field = <literal>``."""
    return f"`{field}` = {quote_literal(value)}"


def one_of(field: pa.Field, values: Sequence[object]) -> str:
    """The rows whose ``field``, a key held as text or as whole numbers, is one of ``values``; of none, no row. Each value is
    written as the column's own type takes it, since the table it was read from may hold the key in the other kind and Lance
    compares a text with no number (pylance 15.0.0, measured 2026-12-25); one the column cannot hold is no row's. An Arrow
    expression's ``isin`` says the same of a ``string`` column alone: Lance refuses it on large text, a dictionary and an
    unsigned number (the same day; over 200,000 rows and 200 values this took as long)."""
    kind = field.type
    if pa.types.is_integer(kind):
        lowest = 0 if pa.types.is_unsigned_integer(kind) else -(1 << (kind.bit_width - 1))
        numbers = [int(str(value)) for value in values if _WHOLE.fullmatch(str(value))]
        written = [str(number) for number in numbers if lowest <= number < lowest + (1 << kind.bit_width)]
    else:
        written = [quote_literal(str(value)) for value in values]
    return f"`{field.name}` IN ({', '.join(written)})" if written else "FALSE"


def holds(field: pa.Field, value: str) -> str:
    """The rows whose ``field`` holds ``value``, text as an address carries it, written as its column's own type takes it:
    Lance compares no number, date or time with a quoted text (pylance 15.0.0, measured 2026-12-23), and has no way to
    write a time of day, which is compared as the text it reads as. A value the type cannot be is written as text, for
    Lance to refuse by what the column holds."""
    kind, text = field.type, quote_literal(value)
    number = pa.types.is_integer(kind) or pa.types.is_floating(kind) or pa.types.is_decimal(kind)
    if (number and _NUMBER.fullmatch(value)) or (pa.types.is_boolean(kind) and value in ("true", "false")):
        return f"`{field.name}` = {value}"
    if pa.types.is_date(kind) or pa.types.is_timestamp(kind):
        return f"`{field.name}` = {'date' if pa.types.is_date(kind) else 'timestamp'} {text}"
    if pa.types.is_time(kind):
        return f"CAST(`{field.name}` AS STRING) = {text}"
    return eq(field.name, value)


def and_(*clauses: str) -> str:
    """AND-join the non-empty clauses (empties dropped, so callers can pass
    optional legs unconditionally)."""
    return " AND ".join(c for c in clauses if c)


def or_(*clauses: str) -> str:
    """OR-join the non-empty clauses, PARENTHESISING each one.

    The parens are the whole point and are not cosmetic: ``AND`` binds tighter than ``OR``,
    and every real caller here ORs together conjunctions built by :func:`and_` (a row key is
    ``doc = 'x' AND chunk = 1``). Joined bare, two keys render as::

        doc = 'a' AND chunk = 1 OR doc = 'b' AND chunk = 2

    which parses as ``(doc='a' AND chunk=1) OR (doc='b' AND chunk=2)`` only by luck of this
    shape — the moment a leg is a bare disjunction or a caller passes a single ``OR`` clause,
    the grouping silently changes and the predicate matches rows nobody asked for. A filter
    that returns the WRONG rows is worse than one that errors, because it looks like data.
    """
    return " OR ".join(f"({c})" for c in clauses if c)
