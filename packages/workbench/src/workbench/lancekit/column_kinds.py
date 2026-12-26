"""The kinds of column a dataset's description gives its roles to, each told from a column's type alone.

One definition for the two sides of a description: a role on a column of another kind is left out where the description
is read (`workbench.lancekit.descriptor.fit_descriptor`), which says so in the words given here (:func:`unlike`), and a
role is offered the columns of its kind (`workbench.lancekit.suggestion`). What each takes is what the views were found
to read of a column of every type (2026-12-23, pylance 15.0.0, pyarrow 25.0.0).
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
_SEARCHED: Final = re.compile(rf"{_PLAIN_TEXT}|(large_)?list<\w+: {_PLAIN_TEXT}( not null)?>")
#: What a person reads that a column of a type holds, by the start of the type's name; text, numbers, vectors and media
#: are told by the column itself (:func:`held_in`).
_HELD: Final = (
    ("bool", "true or false"),
    ("date", "dates"),
    ("timestamp", "dates and times"),
    ("time", "times of day"),
    ("duration", "lengths of time"),
    (_JSON_TYPE, "JSON"),
    ("struct<", "values of several parts"),
    ("map<", "pairs of names and values"),
    *((tensor, "grids of numbers") for tensor in _TENSOR_TYPES),
)
_NUMBER: Final = "numbers"
_WHOLE_NUMBER: Final = "whole numbers"
_WITH_DECIMALS: Final = "numbers with decimals"


class Kind(BaseModel):
    """A kind of column: what tells it, and what a person reads that it holds."""

    model_config = ConfigDict(frozen=True)

    holds: Callable[[ColumnInfo], bool]
    called: str


def held_in(column: ColumnInfo) -> str:
    """What ``column`` holds, as a person reads it: the end of "it holds …"."""
    of = column.arrow_type
    if column.is_blob:
        return "media"
    if column.vector_dim is not None:
        return f"vectors of {column.vector_dim} numbers"
    if column.text:
        return "text from a fixed list" if of.startswith("dictionary") else "text"
    if of in WHOLE_TYPES:
        return _WHOLE_NUMBER
    if of in FLOAT_TYPES or of.startswith("decimal"):
        return _WITH_DECIMALS
    if _BYTES.match(of):
        return "bytes"
    if _LIST.match(of) and BLOB_V2_EXTENSION_NAME in of:
        return "lists of media"
    if _LIST.match(of):
        return "lists of values of several parts" if _LIST_OF_STRUCTS.match(of) else "lists"
    return next((said for start, said in _HELD if of.startswith(start)), f"values of the type {of}")


def unlike(column: ColumnInfo, kind: Kind) -> str:
    """What ``column`` holds in place of what ``kind`` is: "text, not numbers". A number no view reads as one is told by its
    type, which is all that is wrong with it."""
    held = held_in(column)
    if held == kind.called or (kind.called == _NUMBER and held in (_WHOLE_NUMBER, _WITH_DECIMALS)):
        return f"numbers of a type that cannot be read here ({column.arrow_type})"
    return f"{held}, not {kind.called}"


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


KEY: Final = Kind(holds=lambda c: c.text or c.arrow_type in WHOLE_TYPES, called="text or whole numbers")
TEXT: Final = Kind(holds=lambda c: c.text, called="text")
WHOLE: Final = Kind(holds=lambda c: c.arrow_type in WHOLE_TYPES, called=_WHOLE_NUMBER)
NUMBER: Final = Kind(holds=_is_number, called=_NUMBER)
#: A time into a recording. Rows are ordered by it, which Arrow does by no half float, and the app reads it as a number,
#: which a decimal does not reach it as.
SECONDS: Final = Kind(holds=lambda c: _is_number(c) and c.arrow_type != "halffloat", called=_NUMBER)
#: One of the two terms of a frame's or a sample's length: an int32, `AVRational`'s width and the labels'
#: ``time_base_num`` and ``time_base_den``, so a term the media states is held whole and read back as the number it was.
RATE_TERM: Final = Kind(holds=lambda c: c.arrow_type == "int32", called=_WHOLE_NUMBER)
#: How sure a model was, which a whole number says nothing of.
CONFIDENCE: Final = Kind(holds=lambda c: c.arrow_type in FLOAT_TYPES, called="numbers from 0 to 1")
#: Text as Lance's keyword search reads it (`lance_docs/lance/format/index/scalar/fts.md`): in a list too, and never
#: through a dictionary. A search of JSON is written ``path,type,value`` (the same page, § Json Type), and the words a
#: person types are refused.
SEARCHED: Final = Kind(holds=lambda c: _SEARCHED.fullmatch(c.arrow_type) is not None, called="plain text")
#: Text of its own in each row, as a person reads an item by it.
WRITTEN: Final = Kind(holds=lambda c: re.fullmatch(_PLAIN_TEXT, c.arrow_type) is not None, called="plain text")
VECTOR: Final = Kind(holds=lambda c: c.vector_dim is not None, called="vectors")
#: What a player reads in ranges, which Lance answers of a blob alone.
MEDIA: Final = Kind(holds=lambda c: c.is_blob, called="media (a blob column)")
#: How many there are of something: a decimal and true or false (1 and 0) read as numbers too.
COUNT: Final = Kind(holds=lambda c: _is_number(c) or c.arrow_type.startswith("decimal") or c.arrow_type == "bool", called=_NUMBER)
#: A point's place on a map, which a day (its number) is as well.
PLACE: Final = Kind(holds=lambda c: COUNT.holds(c) or c.arrow_type == "date32[day]", called=_NUMBER)
#: What a map's points are grouped by.
GROUP: Final = Kind(holds=lambda c: c.arrow_type in WHOLE_TYPES or c.arrow_type in ("bool", "date32[day]"), called=_WHOLE_NUMBER)
#: What the app writes out, if oddly: a list by its values, and a cell of plain bytes as none.
SHOWN: Final = Kind(holds=_is_shown, called="values that can be written out")
SINGLE: Final = Kind(holds=lambda c: _is_single(c) and not c.arrow_type.startswith(_TENSOR_TYPES), called="single values")
#: What Lance compares with a value in a filter: it has no literal for a duration, and compares no JSON.
COMPARED: Final = Kind(holds=_is_compared, called="values a filter can compare")
#: What is written on one line beside an item.
ON_ONE_LINE: Final = Kind(holds=lambda c: _is_compared(c) or c.arrow_type.startswith("duration"), called="values written on one line")
PICTURE: Final = Kind(holds=lambda c: c.is_blob or _BYTES.match(c.arrow_type) is not None, called="pictures")
JSON: Final = Kind(holds=_is_json, called="JSON")
#: A topic tree: a struct is answered as the JSON it reads as.
TREE: Final = Kind(holds=lambda c: _is_json(c) or c.arrow_type.startswith("struct<"), called="JSON")
TIMED_WORDS: Final = Kind(holds=lambda c: _is_json(c) or _LIST_OF_STRUCTS.match(c.arrow_type) is not None, called="lists of timed words")
#: What a view passes on unread.
ANY: Final = Kind(holds=lambda _: True, called="any values")


__all__ = [
    "ANY",
    "COMPARED",
    "CONFIDENCE",
    "COUNT",
    "FLOAT_TYPES",
    "GROUP",
    "JSON",
    "KEY",
    "MEDIA",
    "NUMBER",
    "ON_ONE_LINE",
    "PICTURE",
    "PLACE",
    "RATE_TERM",
    "SEARCHED",
    "SECONDS",
    "SHOWN",
    "SINGLE",
    "TEXT",
    "TIMED_WORDS",
    "TREE",
    "VECTOR",
    "WHOLE",
    "WHOLE_TYPES",
    "WRITTEN",
    "Kind",
    "held_in",
    "unlike",
]
