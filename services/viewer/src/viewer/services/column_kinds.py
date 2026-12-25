"""What a column holds, from its Arrow field alone: the one reading of a type that the plain rows, their filters, a
query's answer and the views a person sets up share.

A field's Arrow type says how its values are stored, and two things say more than that. A dictionary's values are of its
value type. An extension type is told by its name (Arrow's columnar format, § Extension Types): Lance answers Arrow's own
as pyarrow's types and its `bfloat16` as two plain bytes with the name in the field's metadata, since the type itself is
registered only by a module that needs pandas (pylance 15.0.0, ``lance.arrow``). One no reader here knows is what it is
stored as, as the format asks.
"""

from __future__ import annotations

from collections.abc import Callable
from enum import StrEnum
from typing import Any, Final

import numpy as np
import pyarrow as pa

from workbench.lancekit.blobs import is_blob_field
from workbench.lancekit.introspect import is_text_type


class ColumnKind(StrEnum):
    TEXT = "text"
    INTEGER = "integer"
    FLOAT = "float"
    DECIMAL = "decimal"
    BOOLEAN = "boolean"
    TIMESTAMP = "timestamp"
    DATE = "date"
    TIME = "time"
    DURATION = "duration"
    UUID = "uuid"
    VECTOR = "vector"
    JSON = "json"
    BINARY = "binary"
    BLOB = "blob"
    OTHER = "other"


#: The extension types whose values are more than their storage says: Arrow's own (its Canonical Extension Types) and
#: Lance's (`lance_docs/lance/guide/arrays.md`). A tensor of a fixed shape is stored as the vector it is.
_JSON: Final = "arrow.json"
_BOOL8: Final = "arrow.bool8"
_BFLOAT16: Final = "lance.bfloat16"
_EXTENSIONS: Final = {_JSON: ColumnKind.JSON, "arrow.uuid": ColumnKind.UUID, _BOOL8: ColumnKind.BOOLEAN, _BFLOAT16: ColumnKind.FLOAT}


def _is_binary(t: pa.DataType) -> bool:
    return pa.types.is_binary(t) or pa.types.is_large_binary(t) or pa.types.is_fixed_size_binary(t) or pa.types.is_binary_view(t)


#: What each stored type holds, the first that fits.
_STORED: Final[tuple[tuple[Callable[[pa.DataType], bool], ColumnKind], ...]] = (
    (is_text_type, ColumnKind.TEXT),
    (pa.types.is_boolean, ColumnKind.BOOLEAN),
    (pa.types.is_integer, ColumnKind.INTEGER),
    (pa.types.is_floating, ColumnKind.FLOAT),
    (pa.types.is_decimal, ColumnKind.DECIMAL),
    (pa.types.is_timestamp, ColumnKind.TIMESTAMP),
    (pa.types.is_date, ColumnKind.DATE),
    (pa.types.is_time, ColumnKind.TIME),
    (pa.types.is_duration, ColumnKind.DURATION),
    (_is_binary, ColumnKind.BINARY),
    (pa.types.is_nested, ColumnKind.JSON),
)


def extension_name(field: pa.Field) -> str | None:
    """The extension type ``field`` is of, registered here or only named in its metadata; none for a plain type."""
    if isinstance(field.type, pa.BaseExtensionType):
        return field.type.extension_name
    named = (field.metadata or {}).get(b"ARROW:extension:name")
    return named.decode() if named else None


def value_type(field: pa.Field) -> pa.DataType:
    """The type ``field``'s values are stored as: a dictionary's value type, an extension type's storage."""
    t = field.type
    while isinstance(t, pa.BaseExtensionType) or pa.types.is_dictionary(t):
        t = t.storage_type if isinstance(t, pa.BaseExtensionType) else t.value_type
    return t


def column_kind(field: pa.Field) -> ColumnKind:
    """How a column is rendered, sorted and asked of, from its Arrow field alone."""
    if is_blob_field(field):
        return ColumnKind.BLOB
    if (known := _EXTENSIONS.get(extension_name(field) or "")) is not None:
        return known
    t = value_type(field)
    if pa.types.is_fixed_size_list(t) and column_kind(t.value_field) in (ColumnKind.FLOAT, ColumnKind.INTEGER):
        return ColumnKind.VECTOR
    return next((kind for holds, kind in _STORED if holds(t)), ColumnKind.OTHER)


def is_json(field: pa.Field) -> bool:
    """Whether ``field`` holds JSON values, whose text Lance's SQL gives by ``json_extract(c, '$')``."""
    return extension_name(field) == _JSON


def is_bfloat16(field: pa.Field) -> bool:
    """Whether ``field`` holds single ``bfloat16`` values: two bytes to Lance, which orders and compares them as bytes."""
    return extension_name(field) == _BFLOAT16


def vector_dim(field: pa.Field) -> int | None:
    """How many values a vector column's cell holds; none for a column of another kind."""
    return value_type(field).list_size if column_kind(field) is ColumnKind.VECTOR else None


def plain_values(column: pa.ChunkedArray, field: pa.Field) -> pa.ChunkedArray:
    """``column``, read from ``field``, as Arrow's kernels and numpy take its values: a dictionary's decoded, a byte that is
    a boolean one, a ``bfloat16`` widened, any other extension type as it is stored, a cut text (``left`` answers a
    ``string_view``, which some kernels do not take) plain."""
    return pa.chunked_array([_plain(chunk, field) for chunk in column.chunks], type=_plain(pa.nulls(0, column.type), field).type)


def _plain(chunk: pa.Array, field: pa.Field) -> pa.Array:
    values: Any = chunk.dictionary_decode() if pa.types.is_dictionary(chunk.type) else chunk
    values = values.storage if isinstance(values, pa.ExtensionArray) else values
    t = values.type
    if pa.types.is_string_view(t):
        return values.cast(pa.string())
    if extension_name(field) == _BOOL8:
        return values.cast(pa.bool_())
    if is_bfloat16(field):
        return _widened(values)
    if pa.types.is_fixed_size_list(field.type) and is_bfloat16(field.type.value_field):
        # `values` answers a list's items from its first row, whatever slice of it this is.
        items = values.values.slice(values.offset * t.list_size, len(values) * t.list_size)
        return pa.FixedSizeListArray.from_arrays(_widened(items), t.list_size, mask=values.is_null())
    return values


def _widened(halves: Any) -> pa.Array:
    """``bfloat16`` values as the float32 each is the upper half of."""
    stored = halves.storage if isinstance(halves, pa.ExtensionArray) else halves
    two_bytes = np.frombuffer(stored.buffers()[1] or b"", dtype="<u2")[stored.offset : stored.offset + len(stored)]
    return pa.array((two_bytes.astype(np.uint32) << 16).view(np.float32), mask=np.asarray(stored.is_null()))


__all__ = ["ColumnKind", "column_kind", "is_bfloat16", "is_json", "plain_values", "value_type", "vector_dim"]
