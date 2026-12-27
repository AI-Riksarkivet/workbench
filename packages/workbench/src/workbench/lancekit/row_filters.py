"""A table's filters: what a reader may ask of a column by its Arrow type, and the one Lance predicate it becomes. Every
door that narrows rows takes them, of a described dataset and of a plain table alike.

A filter is a column, an operator and a value (:class:`RowFilter`), never SQL: the operator is one its column's kind
(`workbench.lancekit.cell_kinds`) offers (:func:`operators_of`, which each column of a page is answered with), the value
is converted by the column's own Arrow type and refused where it cannot be (:func:`_literal`), and only then rendered,
through the one escaping of values (`workbench.lancekit.predicate`) and the one quoting of columns (:func:`quote_column`).

A filter on ``topic`` (`workbench.lancekit.capability_tables.TOPIC_FILTER`) of a table that has no column of that name is
one on any of its topic layers: a topic chosen in the tree is a name, whichever layer holds it (:func:`asked_of`).

What Lance does with each, measured 2026-12-21 on pylance 15.0.0 and read in `lance_docs/lance/guide/read_and_write.md`
§ Filter push-down:

- ``contains`` finds a substring exactly, upper and lower case told apart (`lance_docs/lance/guide/scalar_indexing.md`
  § Choose an Index Type names the indexes that serve it); of a list it asks for one whole item, ``array_has``; and of a
  JSON value for a substring of its text as the page writes it, ``json_extract(c, '$')``.
- a comparison leaves nulls out, so "is not" is written with ``OR … IS NULL``: a row holding nothing does not hold the
  value either.
- ``>`` and ``>=`` admit NaN, which Lance orders above every number: a comparison leaves NaN out.
- a timestamp is compared with a typed literal of the column's precision, in UTC for a column with a time zone (a
  literal with no offset is read in the column's own zone).
- a time of day has no literal: it is compared as text, ``hh:mm:ss`` with 0, 3, 6 or 9 decimals as Lance casts it,
  which orders as the times do.
- a decimal's literal holds at most 38 digits, and none has a negative scale, whose comparison with a decimal of
  another scale ends the process's worker (a division by zero): a wider one's value is cast to the column's own type,
  and a column of a negative scale is compared as a decimal of 76 digits and none after the point.
- a duration is compared as a count of its own unit, a UUID as its sixteen bytes.
- ``IS NULL`` on a list reads each row's list (15,758 reads for 20,000 rows, where ``array_has`` took 5 for 200,000), and
  on a plain binary column every value whole: neither is offered. A blob column's reads its descriptors alone, a
  vector's its values.
"""

from __future__ import annotations

import datetime
import decimal
import math
import re
import uuid
from collections.abc import Callable, Sequence
from enum import StrEnum
from typing import Annotated, Any, Final

import numpy as np
import pyarrow as pa
from fastapi import Query
from pydantic import BaseModel, ConfigDict, Field
from pydantic import ValidationError as PydanticValidationError

from workbench.exceptions import UnprocessableError, ValidationError
from workbench.lancekit.capability_tables import TOPIC_FILTER, topic_layer_columns
from workbench.lancekit.cell_kinds import ColumnKind, column_kind, is_bfloat16, is_json, value_type
from workbench.lancekit.predicate import and_, or_, quote_literal


#: The most filters one read takes, and the longest value one names.
MAX_FILTERS: Final = 12
MAX_FILTER_CHARS: Final = 500


class FilterOperator(StrEnum):
    EQ = "eq"
    NE = "ne"
    CONTAINS = "contains"
    LT = "lt"
    LTE = "lte"
    GT = "gt"
    GTE = "gte"
    IS_TRUE = "is_true"
    IS_FALSE = "is_false"
    IS_NULL = "is_null"
    NOT_NULL = "not_null"


#: The operators that take no value.
VALUELESS: Final = frozenset({FilterOperator.IS_TRUE, FilterOperator.IS_FALSE, FilterOperator.IS_NULL, FilterOperator.NOT_NULL})

_NULLS: Final = (FilterOperator.IS_NULL, FilterOperator.NOT_NULL)
_EQUAL: Final = (FilterOperator.EQ, FilterOperator.NE)
_ORDERED: Final = {FilterOperator.LT: "<", FilterOperator.LTE: "<=", FilterOperator.GT: ">", FilterOperator.GTE: ">="}


#: Each operator as a sentence says it, after its column.
_WORDS: Final = {
    FilterOperator.EQ: "is",
    FilterOperator.NE: "is not",
    FilterOperator.CONTAINS: "contains",
    FilterOperator.LT: "is less than",
    FilterOperator.LTE: "is at most",
    FilterOperator.GT: "is more than",
    FilterOperator.GTE: "is at least",
    FilterOperator.IS_TRUE: "is true",
    FilterOperator.IS_FALSE: "is false",
    FilterOperator.IS_NULL: "is null",
    FilterOperator.NOT_NULL: "is not null",
}


#: The query a door takes its filters on: ``filter=<a RowFilter as JSON>``, repeated.
FiltersParam = Annotated[
    list[str] | None,
    Query(
        alias="filter",
        max_length=MAX_FILTERS,
        description='A filter as `{"column": …, "op": …, "value": …}`, repeated: a row must meet every one. A column\'s `operators` names what it takes.',
    ),
]


class RowFilter(BaseModel):
    """One filter as a reader asks it: ``value`` as text, whatever the column's type, and none for :data:`VALUELESS`."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    column: str = Field(min_length=1, max_length=256)
    op: FilterOperator
    value: str | None = Field(default=None, max_length=MAX_FILTER_CHARS)

    @property
    def words(self) -> str:
        """The filter as a sentence says it: ``year is at least 1890``."""
        said = f"{self.column} {_WORDS[self.op]}"
        return said if self.value is None else f"{said} {self.value}"

    @classmethod
    def parse(cls, values: list[str] | None) -> tuple[RowFilter, ...]:
        """The filters ``values`` name (:data:`FiltersParam`).

        Raises:
            UnprocessableError: One is not a filter's JSON; the message says which part of it is wrong.
        """
        try:
            return tuple(cls.model_validate_json(value) for value in values or ())
        except PydanticValidationError as exc:
            wrong = "; ".join(f"{'.'.join(str(at) for at in error['loc']) or 'filter'}: {error['msg']}" for error in exc.errors(include_url=False))
            raise UnprocessableError(f"a filter could not be read: {wrong}") from exc


class FilterRefused(UnprocessableError):
    """A filter its table does not take, named whole (``column``, ``op`` and ``value``, null for one that takes none)
    so that a page can let go of that one and no other."""

    problem_type = "about:blank#filter-refused"

    def __init__(self, asked: RowFilter, detail: str) -> None:
        super().__init__(detail, extensions={"filter": {"column": asked.column, "op": asked.op.value, "value": asked.value}})


#: What a filter may ask of a column, by its kind.
_OPERATORS: Final[dict[ColumnKind, tuple[FilterOperator, ...]]] = {
    ColumnKind.TEXT: (FilterOperator.CONTAINS, *_EQUAL, *_NULLS),
    ColumnKind.BOOLEAN: (FilterOperator.IS_TRUE, FilterOperator.IS_FALSE, *_NULLS),
    ColumnKind.UUID: (*_EQUAL, *_NULLS),
    ColumnKind.VECTOR: _NULLS,
    ColumnKind.BLOB: _NULLS,
    **dict.fromkeys(
        (ColumnKind.INTEGER, ColumnKind.FLOAT, ColumnKind.DECIMAL, ColumnKind.DATE, ColumnKind.TIMESTAMP, ColumnKind.TIME, ColumnKind.DURATION),
        (*_EQUAL, *_ORDERED, *_NULLS),
    ),
}


def operators_of(field: pa.Field) -> list[FilterOperator]:
    """What a filter may ask of ``field``, by its type alone; nothing for one no predicate names or answers cheaply."""
    if "`" in field.name or "." in field.name or is_bfloat16(field):
        return []
    if _item(field) is not None:
        return [FilterOperator.CONTAINS]
    if is_json(field):
        return [FilterOperator.CONTAINS, *_NULLS]
    return [*_OPERATORS.get(column_kind(field), ())]


def _item(field: pa.Field) -> pa.Field | None:
    """The item of a list whose items a value names exactly, text or whole numbers; none for any other column."""
    t = field.type
    if not (pa.types.is_list(t) or pa.types.is_large_list(t)):
        return None
    return t.value_field if column_kind(t.value_field) in (ColumnKind.TEXT, ColumnKind.INTEGER) else None


def predicate_of(asked: RowFilter, field: pa.Field, quoted: str) -> str:
    """``asked`` as Lance's SQL reads it, over ``field`` written as ``quoted``.

    Raises:
        FilterRefused: The column's type does not offer the operator, the operator lacks its value or takes none,
            or the value is not one the type holds; each names the column.
    """
    name, op = field.name, asked.op
    offered = operators_of(field)
    if op not in offered:
        can = f"it takes {', '.join(offered)}" if offered else "no filter reads it"
        raise FilterRefused(asked, f"column {name!r} holds {field.type} values, which the filter {op.value!r} does not apply to: {can}")
    if op in VALUELESS:
        if asked.value is not None:
            raise FilterRefused(asked, f"the filter {op.value!r} on column {name!r} takes no value")
        # A boolean stored as a byte (Arrow's `bool8`) is true for every value but 0.
        in_a_byte = pa.types.is_integer(value_type(field))
        return {
            FilterOperator.IS_TRUE: f"{quoted} <> 0" if in_a_byte else f"{quoted} IS TRUE",
            FilterOperator.IS_FALSE: f"{quoted} = 0" if in_a_byte else f"{quoted} IS FALSE",
            FilterOperator.IS_NULL: f"{quoted} IS NULL",
            FilterOperator.NOT_NULL: f"{quoted} IS NOT NULL",
        }[op]
    if asked.value is None or (op is FilterOperator.CONTAINS and not asked.value):
        raise FilterRefused(asked, f"the filter {op.value!r} on column {name!r} needs a value")
    if op is FilterOperator.CONTAINS:
        if (item := _item(field)) is not None:
            return f"array_has({quoted}, {_literal(asked, asked.value, field, item)})"
        text = f"json_extract({quoted}, '$')" if is_json(field) else quoted
        return f"contains({text}, {quote_literal(asked.value)})"
    literal = _literal(asked, asked.value, field, field)
    read = _compared_as(quoted, value_type(field))
    if op is FilterOperator.EQ:
        return f"{read} = {literal}"
    if op is FilterOperator.NE:
        return f"({or_(f'{read} <> {literal}', f'{quoted} IS NULL')})"
    compared = f"{read} {_ORDERED[op]} {literal}"
    return f"({and_(compared, f'NOT isnan({quoted})')})" if column_kind(field) is ColumnKind.FLOAT else compared


def quote_column(name: str) -> str:
    """``name`` as pylance's SQL reads a column: in backticks (`lance_docs/lance/guide/read_and_write.md` § Filter
    push-down). The one quoting of a column a request names.

    Raises:
        ValidationError: The name holds a backtick or a period, which pylance's SQL cannot name (a period it reads as a
            nested field, the same page's warning; a backtick ends the quote).
    """
    if "`" in name or "." in name:
        raise ValidationError(f"column {name!r} cannot be named in a filter")
    return f"`{name}`"


def asked_of(schema: pa.Schema, asked: RowFilter) -> list[RowFilter]:
    """``asked`` as filters of columns a table of ``schema`` holds, one of which a row must meet: itself, or for a topic
    one of each topic layer.

    Raises:
        FilterRefused: The table has no such column, or a topic is asked for otherwise than by its name.
    """
    if asked.column in schema.names:
        return [asked]
    layers = topic_layer_columns(schema.names) if asked.column == TOPIC_FILTER else []
    if not layers:
        raise FilterRefused(asked, f"the table has no column {asked.column!r} to filter by")
    if asked.op is not FilterOperator.EQ:
        raise FilterRefused(asked, f"a topic is filtered by its name alone: {FilterOperator.EQ.value!r}, not {asked.op.value!r}")
    return [asked.model_copy(update={"column": layer}) for layer in layers]


def where_of(schema: pa.Schema, filters: Sequence[RowFilter]) -> str:
    """The one Lance predicate ``filters`` make over a table of ``schema``, every one of them met; empty for none.

    Raises:
        FilterRefused: One names no column of the table, or an operator or a value its column does not take.
    """
    clauses = []
    for asked in filters:
        met = [predicate_of(one, schema.field(one.column), quote_column(one.column)) for one in asked_of(schema, asked)]
        clauses.append(met[0] if len(met) == 1 else f"({or_(*met)})")
    return and_(*clauses)


#: The most digits a decimal's literal holds (Decimal128), and the type that holds a decimal of any scale below 0.
_LITERAL_DIGITS: Final = 38
_WHOLE_DECIMAL: Final = "Decimal256(76, 0)"


def _compared_as(quoted: str, t: pa.DataType) -> str:
    """What a value of a column stored as ``t`` is compared with: the column itself, but where Lance has no literal of its
    type (the module's note)."""
    if pa.types.is_time(t):
        return f"CAST({quoted} AS STRING)"
    return f"arrow_cast({quoted}, '{_WHOLE_DECIMAL}')" if pa.types.is_decimal(t) and t.scale < 0 else quoted


#: The decimals of a second each Arrow unit keeps, and its name in Lance's SQL.
_DECIMALS: Final = {"s": 0, "ms": 3, "us": 6, "ns": 9}
_UNITS: Final = {"s": "Second", "ms": "Millisecond", "us": "Microsecond", "ns": "Nanosecond"}
#: A time stamp's offset from UTC, at its end.
_OFFSET: Final = re.compile(r"(?:Z|[+-]\d{2}:?\d{2})$")


def _literal(asked: RowFilter, value: str, field: pa.Field, held: pa.Field) -> str:
    """``value`` as a SQL literal of what column ``field`` holds, ``held`` (itself, or its list's item), converted by
    that type first.

    Raises:
        FilterRefused: The type cannot hold it; the message names the column, what it holds and the value.
    """
    t = value_type(held)
    kind = column_kind(held)
    if kind is ColumnKind.TEXT:
        return quote_literal(value)
    try:
        return _WRITTEN.get(kind, _integer)(value.strip(), t)
    except (ValueError, ArithmeticError, pa.ArrowException) as exc:
        raise FilterRefused(asked, f"column {field.name!r} holds {_asked_as(value.strip(), kind, t)}, and {value!r} is not one") from exc


def _asked_as(text: str, kind: ColumnKind, t: Any) -> str:
    """What a value of a column of ``kind``, stored as ``t``, is written as, where ``text`` is not one: with the limit it
    is past where it is a number."""
    match kind:
        case ColumnKind.DATE:
            return "dates such as 2024-01-31"
        case ColumnKind.TIME:
            return f"times of day such as 14:25:30, to the {_UNITS[t.unit].lower()}"
        case ColumnKind.TIMESTAMP:
            return f"moments such as 2024-01-31T14:25:30, to the {_UNITS[t.unit].lower()}"
        case ColumnKind.DURATION:
            return "whole seconds" if t.unit == "s" else f"seconds, to the {_UNITS[t.unit].lower()}"
        case ColumnKind.UUID:
            return "UUIDs"
        case ColumnKind.DECIMAL if t.scale < 0:
            return f"multiples of {10**-t.scale}"
        case ColumnKind.DECIMAL:
            return f"numbers of at most {t.precision} digits, {t.scale or 'none'} of them after the point"
        case ColumnKind.FLOAT:
            past = re.fullmatch(r"[+-]?[\d.]+(e[+-]?\d+)?", text, re.IGNORECASE) is not None
            return f"numbers up to {np.finfo(f'f{t.bit_width // 8}').max:.6g}" if past else "numbers"
    held = np.iinfo(str(t))
    return f"whole numbers from {held.min} to {held.max}" if re.fullmatch(r"[+-]?\d+", text) else "whole numbers"


#: What a number is written as: Python's own reader takes digits apart (``1_0``) and Arrow's hexadecimal (``0x10``), and
#: neither is what a person who types one by mistake asked for.
_NUMBER: Final = re.compile(r"[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?", re.ASCII)


def _as_number(text: str) -> str:
    if _NUMBER.fullmatch(text) is None:
        raise ValueError("not a number")
    return text


def _cast(text: str, t: pa.DataType) -> pa.Scalar:
    return pa.scalar(text, pa.string()).cast(t)


def _integer(text: str, t: pa.DataType) -> str:
    return quote_literal(_cast(_as_number(text), t).as_py())


def _float(text: str, t: pa.DataType) -> str:
    number = float(_as_number(text))
    if not math.isfinite(number) or not math.isfinite(pa.scalar(number, pa.float64()).cast(t).as_py()):
        raise ValueError("not a finite number")
    return quote_literal(number)


def _date(text: str, t: pa.DataType) -> str:
    return f"date {quote_literal(_cast(text, t).cast(pa.string()).as_py())}"


def _decimal(text: str, t: pa.Decimal128Type) -> str:
    """A decimal of the column's own type: by a cast where a literal has not the digits or the scale (the module's note)."""
    digits = quote_literal(f"{_cast(_as_number(text), t).as_py():f}")
    if t.scale < 0:
        return f"arrow_cast({digits}, '{_WHOLE_DECIMAL}')"
    return f"arrow_cast({digits}, 'Decimal256({t.precision}, {t.scale})')" if t.precision > _LITERAL_DIGITS else f"decimal({t.precision},{t.scale}) {digits}"


def _duration(text: str, t: pa.DurationType) -> str:
    """A duration, asked in seconds, as a count of the column's own unit."""
    count = decimal.Decimal(_as_number(text)).scaleb(_DECIMALS[t.unit])
    if count != count.to_integral_value():
        raise ValueError(f"finer than the column's {t.unit}")
    return f"arrow_cast({pa.scalar(int(count), pa.int64()).as_py()}, 'Duration({_UNITS[t.unit]})')"


def _uuid(text: str, _: pa.DataType) -> str:
    return f"X'{uuid.UUID(text).hex}'"


def _timestamp(text: str, t: pa.TimestampType) -> str:
    """A time stamp as a literal of the column's precision; one with no offset is UTC, as the page writes a zoned column."""
    zoned = t.tz is not None
    if zoned and not _OFFSET.search(text):
        text += "Z" if ":" in text else "T00:00Z"
    moment = pa.scalar(text, pa.string()).cast(pa.timestamp(t.unit, "UTC") if zoned else t)
    return f"timestamp({_DECIMALS[t.unit]}) {quote_literal(moment.cast(pa.string()).as_py())}"


def _time_of_day(text: str, t: pa.DataType) -> str:
    """A time of day as the text Lance casts one to: ``hh:mm:ss``, then no decimals, or three, six or nine of them."""
    unit = "ns" if t == pa.time64("ns") else "us" if t == pa.time64("us") else "ms" if t == pa.time32("ms") else "s"
    clock, _, decimals = text.partition(".")
    whole = datetime.time.fromisoformat(clock)
    if whole.tzinfo is not None or (decimals and not decimals.isdecimal()):
        raise ValueError("not a time of day")
    kept = decimals.rstrip("0")
    if len(kept) > _DECIMALS[unit]:
        raise ValueError(f"finer than the column's {unit}")
    kept = kept.ljust(-(-len(kept) // 3) * 3, "0")
    return quote_literal(whole.strftime("%H:%M:%S") + (f".{kept}" if kept else ""))


#: How a value of each kind is written as a literal, from its text and the type it is stored as; any other is an integer.
_WRITTEN: Final[dict[ColumnKind, Callable[[str, Any], str]]] = {
    ColumnKind.FLOAT: _float,
    ColumnKind.DECIMAL: _decimal,
    ColumnKind.DATE: _date,
    ColumnKind.TIME: _time_of_day,
    ColumnKind.TIMESTAMP: _timestamp,
    ColumnKind.DURATION: _duration,
    ColumnKind.UUID: _uuid,
}


#: The scalar indexes (`workbench.lancekit.introspect.IndexInfo.index_type`) that answer an equality, a range or a null
#: whole: Lance's plan then reads no row of the column (measured: a BTREE answered each of them over 10,000,000 rows in
#: 1 to 17 ms). A zone map is not one: over values in no order it skips nothing (`lance_docs/lance/guide/scalar_indexing.md`).
_ORDERING_INDEXES: Final = frozenset({"BTree", "Bitmap"})
#: The one that answers which lists hold an item (its plan is a ``ScalarIndexQuery`` over it).
_LISTED_INDEX: Final = "LabelList"
#: Three letters or digits together, what an N-gram index needs of a value to narrow a substring by it.
_TRIGRAM: Final = re.compile(r"[^\W_]{3}")


def served_by_index(asked: RowFilter, field: pa.Field, index_types: set[str]) -> bool:
    """Whether an index on the column answers ``asked`` without a read of the whole column."""
    if asked.op is FilterOperator.CONTAINS:
        if _item(field) is not None:
            return _LISTED_INDEX in index_types
        return "FM" in index_types or ("NGram" in index_types and _TRIGRAM.search(asked.value or "") is not None)
    return bool(index_types & _ORDERING_INDEXES) and _compared_as(field.name, value_type(field)) == field.name


__all__ = [
    "MAX_FILTERS",
    "VALUELESS",
    "FilterOperator",
    "FilterRefused",
    "FiltersParam",
    "RowFilter",
    "asked_of",
    "operators_of",
    "quote_column",
    "served_by_index",
    "where_of",
]
