"""A plain table's filters: what a reader may ask of a column by its Arrow type, and the one Lance predicate it becomes.

A filter is a column, an operator and a value (:class:`RowFilter`), never SQL: the operator is one its column's type
offers (:func:`operators_of`, which each column of a page is answered with), the value is converted by the column's own
Arrow type and refused where it cannot be (:func:`_literal`), and only then rendered, through the one escaping of
values (`workbench.lancekit.predicate`) and the one quoting of columns (`viewer.services.plain_rows.quote_column`).

What Lance does with each, measured 2026-12-21 on pylance 15.0.0 and read in `lance_docs/lance/guide/read_and_write.md`
§ Filter push-down:

- ``contains`` finds a substring exactly, upper and lower case told apart (`lance_docs/lance/guide/scalar_indexing.md`
  § Choose an Index Type names the indexes that serve it).
- a comparison leaves nulls out, so "is not" is written with ``OR … IS NULL``: a row holding nothing does not hold the
  value either.
- ``>`` and ``>=`` admit NaN, which Lance orders above every number: a comparison leaves NaN out.
- a timestamp is compared with a typed literal of the column's precision, in UTC for a column with a time zone (a
  literal with no offset is read in the column's own zone).
- a time of day has no literal: it is compared as text, ``hh:mm:ss`` with 0, 3, 6 or 9 decimals as Lance casts it,
  which orders as the times do.
- ``IS NULL`` on a list reads each row's list (15,758 reads for 20,000 rows), and on a plain binary column every value
  whole: neither is offered. A blob column's reads its descriptors alone, a vector's its values.
"""

from __future__ import annotations

import datetime
import math
import re
from enum import StrEnum
from typing import Annotated, Final

import pyarrow as pa
from fastapi import Query
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from workbench.exceptions import UnprocessableError
from workbench.lancekit.blobs import is_blob_field
from workbench.lancekit.introspect import is_text_type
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


#: The query the rows door takes its filters on: ``filter=<a RowFilter as JSON>``, repeated.
FiltersParam = Annotated[
    list[str] | None,
    Query(
        alias="filter",
        max_length=MAX_FILTERS,
        description='A filter as `{"column": …, "op": …, "value": …}`, repeated: a row must meet every one. The column view\'s `operators` names what each column takes.',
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
        except ValidationError as exc:
            wrong = "; ".join(f"{'.'.join(str(at) for at in error['loc']) or 'filter'}: {error['msg']}" for error in exc.errors(include_url=False))
            raise UnprocessableError(f"a filter could not be read: {wrong}") from exc


def operators_of(field: pa.Field) -> list[FilterOperator]:
    """What a filter may ask of ``field``, by its type alone; nothing for one no predicate names or answers cheaply."""
    t = field.type
    if "`" in field.name or "." in field.name:
        return []
    if is_blob_field(field):
        return [*_NULLS]
    if is_text_type(t):
        return [FilterOperator.CONTAINS, *_EQUAL, *_NULLS]
    if pa.types.is_boolean(t):
        return [FilterOperator.IS_TRUE, FilterOperator.IS_FALSE, *_NULLS]
    if pa.types.is_integer(t) or pa.types.is_floating(t) or pa.types.is_decimal(t) or pa.types.is_date(t) or pa.types.is_timestamp(t) or pa.types.is_time(t):
        return [*_EQUAL, *_ORDERED, *_NULLS]
    if pa.types.is_duration(t) or (pa.types.is_fixed_size_list(t) and pa.types.is_primitive(t.value_type)):
        return [*_NULLS]
    return []


def predicate_of(asked: RowFilter, field: pa.Field, quoted: str) -> str:
    """``asked`` as Lance's SQL reads it, over ``field`` written as ``quoted``.

    Raises:
        UnprocessableError: The column's type does not offer the operator, the operator lacks its value or takes none,
            or the value is not one the type holds; each names the column.
    """
    name, op = field.name, asked.op
    offered = operators_of(field)
    if op not in offered:
        can = f"it takes {', '.join(offered)}" if offered else "no filter reads it"
        raise UnprocessableError(f"column {name!r} holds {field.type} values, which the filter {op.value!r} does not apply to: {can}")
    if op in VALUELESS:
        if asked.value is not None:
            raise UnprocessableError(f"the filter {op.value!r} on column {name!r} takes no value")
        return {
            FilterOperator.IS_TRUE: f"{quoted} IS TRUE",
            FilterOperator.IS_FALSE: f"{quoted} IS FALSE",
            FilterOperator.IS_NULL: f"{quoted} IS NULL",
            FilterOperator.NOT_NULL: f"{quoted} IS NOT NULL",
        }[op]
    if asked.value is None or (op is FilterOperator.CONTAINS and not asked.value):
        raise UnprocessableError(f"the filter {op.value!r} on column {name!r} needs a value")
    if op is FilterOperator.CONTAINS:
        return f"contains({quoted}, {quote_literal(asked.value)})"
    literal = _literal(asked.value, field)
    read = f"CAST({quoted} AS STRING)" if pa.types.is_time(field.type) else quoted
    if op is FilterOperator.EQ:
        return f"{read} = {literal}"
    if op is FilterOperator.NE:
        return f"({or_(f'{read} <> {literal}', f'{quoted} IS NULL')})"
    compared = f"{read} {_ORDERED[op]} {literal}"
    return f"({and_(compared, f'NOT isnan({quoted})')})" if pa.types.is_floating(field.type) else compared


#: The decimals of a second each Arrow unit keeps.
_DECIMALS: Final = {"s": 0, "ms": 3, "us": 6, "ns": 9}
#: A time stamp's offset from UTC, at its end.
_OFFSET: Final = re.compile(r"(?:Z|[+-]\d{2}:?\d{2})$")


def _literal(value: str, field: pa.Field) -> str:
    """``value`` as a SQL literal of ``field``'s type, converted by that type first.

    Raises:
        UnprocessableError: The type cannot hold it; the message names the column, its type and the value.
    """
    t = field.type
    try:
        if is_text_type(t):
            return quote_literal(value)
        text = value.strip()
        if pa.types.is_floating(t):
            number = float(text)
            if not math.isfinite(number) or not math.isfinite(pa.scalar(number, pa.float64()).cast(t).as_py()):
                raise ValueError("not a finite number")
            return quote_literal(number)
        if pa.types.is_time(t):
            return quote_literal(_time_of_day(text, t))
        if pa.types.is_timestamp(t):
            return _timestamp(text, t)
        written = pa.scalar(text, pa.string()).cast(t).cast(pa.string()).as_py()
    except (ValueError, pa.ArrowException) as exc:
        raise UnprocessableError(f"column {field.name!r} holds {t} values, and {value!r} is not one") from exc
    if pa.types.is_date(t):
        return f"date {quote_literal(written)}"
    if pa.types.is_decimal(t):
        return f"decimal({t.precision},{t.scale}) {quote_literal(written)}"
    return quote_literal(int(written))


def _timestamp(text: str, t: pa.TimestampType) -> str:
    """A time stamp as a literal of the column's precision; one with no offset is UTC, as the page writes a zoned column."""
    zoned = t.tz is not None
    if zoned and not _OFFSET.search(text):
        text += "Z" if ":" in text else "T00:00Z"
    moment = pa.scalar(text, pa.string()).cast(pa.timestamp(t.unit, "UTC") if zoned else t)
    return f"timestamp({_DECIMALS[t.unit]}) {quote_literal(moment.cast(pa.string()).as_py())}"


def _time_of_day(text: str, t: pa.DataType) -> str:
    """A time of day as Lance casts one to text: ``hh:mm:ss``, then no decimals, or three, six or nine of them."""
    unit = "ns" if t == pa.time64("ns") else "us" if t == pa.time64("us") else "ms" if t == pa.time32("ms") else "s"
    clock, _, decimals = text.partition(".")
    whole = datetime.time.fromisoformat(clock)
    if whole.tzinfo is not None or (decimals and not decimals.isdecimal()):
        raise ValueError("not a time of day")
    kept = decimals.rstrip("0")
    if len(kept) > _DECIMALS[unit]:
        raise ValueError(f"finer than the column's {unit}")
    kept = kept.ljust(-(-len(kept) // 3) * 3, "0")
    return whole.strftime("%H:%M:%S") + (f".{kept}" if kept else "")


#: The scalar indexes (`workbench.lancekit.introspect.IndexInfo.index_type`) that answer an equality, a range or a null
#: whole: Lance's plan then reads no row of the column (measured: a BTREE answered each of them over 10,000,000 rows in
#: 1 to 17 ms). A zone map is not one: over values in no order it skips nothing (`lance_docs/lance/guide/scalar_indexing.md`).
_ORDERING_INDEXES: Final = frozenset({"BTree", "Bitmap"})
#: Three letters or digits together, what an N-gram index needs of a value to narrow a substring by it.
_TRIGRAM: Final = re.compile(r"[^\W_]{3}")


def served_by_index(asked: RowFilter, field: pa.Field, index_types: set[str]) -> bool:
    """Whether an index on the column answers ``asked`` without a read of the whole column."""
    if asked.op is FilterOperator.CONTAINS:
        return "FM" in index_types or ("NGram" in index_types and _TRIGRAM.search(asked.value or "") is not None)
    return bool(index_types & _ORDERING_INDEXES) and not pa.types.is_time(field.type)


__all__ = ["MAX_FILTERS", "VALUELESS", "FilterOperator", "FiltersParam", "RowFilter", "operators_of", "predicate_of", "served_by_index"]
