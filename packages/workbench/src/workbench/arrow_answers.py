"""A data answer on the wire: the Arrow a service read, as one or more IPC streams (`docs/design/data-path.md` §5).

Every door that answers rows of data answers them through :func:`arrow_answer`, with the column types Lance read them as;
JSON stays for control answers. The helpers here are the few shapes every such answer shares, each an Arrow operation
over the table read, never a pass over Python rows:

- a text column the answer makes from a closed set is dictionary-encoded (:func:`dictionary_encoded`);
- what the answer is about rides in the schema's metadata (:func:`with_metadata`), a JSON value where it is one;
- several tables in one answer are consecutive streams, each named by its schema's ``part`` (:func:`part`), which the browser
  reads one stream at a time (`@workbench/explorer-api`'s `arrow.ts`);
- rows of one table are joined onto another's by key without reordering either (:func:`take_matching`).
"""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from typing import Final

import pyarrow as pa
import pyarrow.compute as pc
from fastapi import Response

from workbench.arrow_ipc import ARROW_STREAM_MEDIA_TYPE, encode_arrow_stream
from workbench.lancekit.read_summary import answered


#: The schema-metadata key naming a part of a several-table answer.
PART_KEY: Final = "part"

#: The type a closed text column is answered as: 32-bit codes, which arrow-js reads into an ``Int32Array`` without a copy.
CLOSED_TEXT: Final = pa.dictionary(pa.int32(), pa.string())

#: The separator a composite key's values are joined with to be matched as one value (an ASCII unit separator, which no
#: key segment the services name holds).
_KEY_SEPARATOR: Final = "\x1f"


def compute(name: str, *args: object, options: pc.FunctionOptions | None = None) -> pa.Array | pa.ChunkedArray:
    """Arrow compute kernel ``name`` on ``args``, an array or a chunked array as its inputs are: the kernels pyarrow
    generates at import have no static names, so they are called by name."""
    return pc.call_function(name, list(args), options)


def arrow_body(*tables: pa.Table) -> bytes:
    """``tables`` as one body: an IPC stream each, in the order given (what a door keeps in a cache and answers). A
    dictionary column whose chunks were encoded apart (hits fused from several corpora) is given one dictionary first,
    so each stream carries one dictionary per column and a reader never meets a replacement. Its rows are what the
    request answered (`workbench.lancekit.read_summary`)."""
    answered(sum(table.num_rows for table in tables))
    return b"".join(encode_arrow_stream(table.unify_dictionaries()) for table in tables)


def arrow_answer(*tables: pa.Table, headers: Mapping[str, str] | None = None) -> Response:
    """``tables`` as an ``application/vnd.apache.arrow.stream`` response (:func:`arrow_body`)."""
    return arrow_bytes_answer(arrow_body(*tables), headers=headers)


def arrow_bytes_answer(body: bytes, *, headers: Mapping[str, str] | None = None) -> Response:
    """A body :func:`arrow_body` wrote, as an ``application/vnd.apache.arrow.stream`` response."""
    return Response(content=body, media_type=ARROW_STREAM_MEDIA_TYPE, headers=dict(headers or {}))


def with_metadata(table: pa.Table, **values: str | int | bool | object) -> pa.Table:
    """``table`` with ``values`` added to its schema's metadata: a string as it is, a bool as ``true``/``false``, anything
    else as its JSON."""
    metadata = dict(table.schema.metadata or {})
    for key, value in values.items():
        if isinstance(value, str):
            text = value
        elif isinstance(value, bool):
            text = "true" if value else "false"
        else:
            text = json.dumps(value, separators=(",", ":"), default=str)
        metadata[key.encode()] = text.encode()
    return table.replace_schema_metadata(metadata)


def part(table: pa.Table, name: str, **values: str | int | bool | object) -> pa.Table:
    """``table`` named as the part ``name`` of a several-table answer, with ``values`` in its metadata."""
    return with_metadata(table, **{PART_KEY: name}, **values)


def dictionary_encoded(table: pa.Table, names: Sequence[str]) -> pa.Table:
    """``table`` with each of ``names`` it holds as text answered as :data:`CLOSED_TEXT`."""
    for name in names:
        index = table.schema.get_field_index(name)
        if index < 0:
            continue
        column = table.column(index)
        if pa.types.is_dictionary(column.type):
            continue
        encoded = compute("dictionary_encode", column.cast(pa.string())).cast(CLOSED_TEXT)
        table = table.set_column(index, pa.field(name, CLOSED_TEXT, nullable=True), encoded)
    return table


def constant(table: pa.Table, name: str, value: str) -> pa.Table:
    """``table`` with a closed text column ``name`` holding ``value`` on every row (one dictionary entry, all codes 0)."""
    codes = pa.array([0] * table.num_rows, pa.int32())
    column = pa.DictionaryArray.from_arrays(codes, pa.array([value], pa.string()))
    index = table.schema.get_field_index(name)
    field = pa.field(name, CLOSED_TEXT, nullable=True)
    return table.set_column(index, field, column) if index >= 0 else table.append_column(field, column)


def key_of(table: pa.Table, fields: Sequence[str]) -> pa.ChunkedArray:
    """One text value per row naming its ``fields`` together, to match rows of two tables by a composite key (a null
    where any of the fields is null). A single field is cast as it is, so its matching is the column's own."""
    if len(fields) == 1:
        return table.column(fields[0]).cast(pa.string())
    parts = [table.column(field).cast(pa.string()) for field in fields]
    return compute("binary_join_element_wise", *parts, _KEY_SEPARATOR)


def take_matching(rows: pa.Table, row_key: pa.ChunkedArray | pa.Array, other: pa.Table, other_key: pa.ChunkedArray | pa.Array) -> pa.Table:
    """The row of ``other`` whose key matches each row's key, in ``rows``' order (a null row where none does; the first
    where several do), as a table of ``other``'s columns.

    ``pc.index_in`` then ``take``, rather than a join: a hash join reorders its output and refuses nested columns, and the
    answer must keep the order its rows were ranked in.
    """
    found = compute("index_in", row_key, options=pc.SetLookupOptions(value_set=_combined(other_key)))
    return other.take(found)


def _combined(values: pa.ChunkedArray | pa.Array) -> pa.Array:
    return values.combine_chunks() if isinstance(values, pa.ChunkedArray) else values


def null_columns(table: pa.Table, names: Sequence[str]) -> pa.Table:
    """``table`` with each of ``names`` it holds replaced by nulls of its own type: a cell a listing never reads."""
    for name in names:
        index = table.schema.get_field_index(name)
        if index >= 0:
            field = table.schema.field(index)
            table = table.set_column(index, field, pa.nulls(table.num_rows, field.type))
    return table


def binary_columns(schema: pa.Schema) -> list[str]:
    """The columns of ``schema`` that hold plain bytes."""
    return [
        f.name
        for f in schema
        if pa.types.is_binary(f.type) or pa.types.is_large_binary(f.type) or pa.types.is_fixed_size_binary(f.type) or pa.types.is_binary_view(f.type)
    ]


__all__ = [
    "CLOSED_TEXT",
    "PART_KEY",
    "arrow_answer",
    "arrow_body",
    "arrow_bytes_answer",
    "binary_columns",
    "compute",
    "constant",
    "dictionary_encoded",
    "key_of",
    "null_columns",
    "part",
    "take_matching",
    "with_metadata",
]
