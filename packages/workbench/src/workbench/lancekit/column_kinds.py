"""The kinds of column a dataset's description gives its roles to, each told from a column's type alone.

One definition for the two sides of a description: one whose role is on a column of another kind is refused when it is
loaded (`workbench.lancekit.descriptor.validate_descriptor`), and a role is offered the columns of its kind
(`workbench.lancekit.suggestion`). What each takes is what the views were found to read of a column of every type
(2026-12-23, pylance 15.0.0, pyarrow 25.0.0).
"""

from __future__ import annotations

import re
from collections.abc import Callable
from typing import Final

from pydantic import BaseModel, ConfigDict

from workbench.lancekit.blobs import BLOB_V2_EXTENSION_NAME
from workbench.lancekit.introspect import ColumnInfo


WHOLE_TYPES: Final = frozenset({"int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64"})
FLOAT_TYPES: Final = frozenset({"halffloat", "float", "double"})
#: Arrow's JSON extension type, whose values may be JSON as a text column's may.
_JSON_TYPE: Final = "extension<arrow.json>"
#: Arrow's extension types of a whole array in each cell, whose name says nothing of a list.
_TENSOR_TYPES: Final = ("extension<arrow.fixed_shape_tensor", "extension<arrow.variable_shape_tensor")
#: A type that holds a value of several named parts, or media, itself or in a list.
_IN_PARTS: Final = re.compile(rf"struct<|map<|extension<{re.escape(BLOB_V2_EXTENSION_NAME)}")
_LIST: Final = re.compile(r"(large_|fixed_size_)?list(_view)?<")
_LIST_OF_STRUCTS: Final = re.compile(r"(large_)?list(_view)?<\w+: struct<")
_BYTES: Final = re.compile(r"(large_|fixed_size_)?binary(_view)?\b")
#: What a filter compares beside text and numbers, and what is written on one line beside those too.
_MEASURED: Final = re.compile(r"(decimal|date|timestamp|time)\d*\b|bool$")
_PLAIN_TEXT: Final = r"((large_)?string|string_view)"
_SEARCHED: Final = re.compile(rf"{_PLAIN_TEXT}|extension<arrow\.json>|(large_)?list<\w+: {_PLAIN_TEXT}( not null)?>")


class Kind(BaseModel):
    """A kind of column: what tells it, and what a person reads it called."""

    model_config = ConfigDict(frozen=True)

    holds: Callable[[ColumnInfo], bool]
    called: str


def _is_json(column: ColumnInfo) -> bool:
    return column.text or column.arrow_type == _JSON_TYPE


def _is_number(column: ColumnInfo) -> bool:
    return column.arrow_type in WHOLE_TYPES or column.arrow_type in FLOAT_TYPES


def _is_shown(column: ColumnInfo) -> bool:
    return _IN_PARTS.search(column.arrow_type) is None


def _is_single(column: ColumnInfo) -> bool:
    return _is_shown(column) and _LIST.match(column.arrow_type) is None and _BYTES.match(column.arrow_type) is None


def _is_compared(column: ColumnInfo) -> bool:
    return column.text or _is_number(column) or _MEASURED.match(column.arrow_type) is not None


KEY: Final = Kind(holds=lambda c: c.text or c.arrow_type in WHOLE_TYPES, called="text or a whole number")
TEXT: Final = Kind(holds=lambda c: c.text, called="text")
WHOLE: Final = Kind(holds=lambda c: c.arrow_type in WHOLE_TYPES, called="a whole number")
NUMBER: Final = Kind(holds=_is_number, called="a number")
#: A time into a recording. Rows are ordered by it, which Arrow does by no half float, and the app reads it as a number,
#: which a decimal does not reach it as.
SECONDS: Final = Kind(holds=lambda c: _is_number(c) and c.arrow_type != "halffloat", called="a whole number, a float or a double")
#: Text as Lance's keyword search reads it (`lance_docs/lance/format/index/scalar/fts.md`): in a list and in JSON too, and
#: never through a dictionary.
SEARCHED: Final = Kind(holds=lambda c: _SEARCHED.fullmatch(c.arrow_type) is not None, called="plain text")
#: Text of its own in each row, as a person reads an item by it.
WRITTEN: Final = Kind(holds=lambda c: re.fullmatch(_PLAIN_TEXT, c.arrow_type) is not None, called="plain text")
#: How many there are of something: a decimal and true or false (1 and 0) read as numbers too.
COUNT: Final = Kind(holds=lambda c: _is_number(c) or c.arrow_type.startswith("decimal") or c.arrow_type == "bool", called="a number")
#: A point's place on a map, which a day (its number) is as well.
PLACE: Final = Kind(holds=lambda c: COUNT.holds(c) or c.arrow_type == "date32[day]", called="a number")
#: What a map's points are grouped by.
GROUP: Final = Kind(holds=lambda c: c.arrow_type in WHOLE_TYPES or c.arrow_type in ("bool", "date32[day]"), called="a whole number")
#: What the app writes out, if oddly: a list by its values, and a cell of plain bytes as none.
SHOWN: Final = Kind(holds=_is_shown, called="a value that reads as text")
SINGLE: Final = Kind(holds=lambda c: _is_single(c) and not c.arrow_type.startswith(_TENSOR_TYPES), called="a single value that reads as text")
#: What Lance compares with a value in a filter: it has no literal for a duration, and compares no JSON.
COMPARED: Final = Kind(holds=_is_compared, called="a value a filter compares")
#: What is written on one line beside an item.
ON_ONE_LINE: Final = Kind(holds=lambda c: _is_compared(c) or c.arrow_type.startswith("duration"), called="a value written on one line")
PICTURE: Final = Kind(holds=lambda c: c.is_blob or _BYTES.match(c.arrow_type) is not None, called="a blob or a binary column")
JSON: Final = Kind(holds=_is_json, called="JSON")
#: A topic tree: a struct is answered as the JSON it reads as.
TREE: Final = Kind(holds=lambda c: _is_json(c) or c.arrow_type.startswith("struct<"), called="JSON")
TIMED_WORDS: Final = Kind(holds=lambda c: _is_json(c) or _LIST_OF_STRUCTS.match(c.arrow_type) is not None, called="JSON or a list of timed words")
#: What a view passes on unread.
ANY: Final = Kind(holds=lambda _: True, called="any value")


__all__ = [
    "ANY",
    "COMPARED",
    "COUNT",
    "FLOAT_TYPES",
    "GROUP",
    "JSON",
    "KEY",
    "NUMBER",
    "ON_ONE_LINE",
    "PICTURE",
    "PLACE",
    "SEARCHED",
    "SECONDS",
    "SHOWN",
    "SINGLE",
    "TEXT",
    "TIMED_WORDS",
    "TREE",
    "WHOLE",
    "WHOLE_TYPES",
    "WRITTEN",
    "Kind",
]
