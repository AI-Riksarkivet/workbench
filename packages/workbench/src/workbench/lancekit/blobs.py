"""Blob-v2 columns in a Lance table's schema, and what a reader is told of a blob: how many bytes it holds.

A blob-v2 column is identified by the ``lance.blob.v2`` Arrow extension type, registered when ``lance`` is imported, with
the raw ``ARROW:extension:name`` field metadata as the fallback when it is not (`lance_docs/lance/format/table/blob.md`).
Lance keeps one at the top of a table, or in a struct or a list at any depth, and nowhere else (pylance 15.0.0: "Blob v2
can be nested only in Struct, List and LargeList").

A row read with its blobs holds each one's descriptor, which says where its bytes are kept: an external object's location
among it. No answer tells a reader that: the viewer and search read rows with each blob in them as its size alone
(:func:`blobs_sized`, at the read itself: `workbench.lancekit.read_summary.scan`), whatever a description names and
whichever version is read, and the bytes are reached through the signed media door alone (`workbench.lancekit.blob_reads`).
"""

from __future__ import annotations

from typing import Final

import pyarrow as pa
import pyarrow.compute as pc


__all__ = ["BLOB_V2_EXTENSION_NAME", "EXTERNAL", "blobs_sized", "holds_blob", "is_blob_field"]

BLOB_V2_EXTENSION_NAME = "lance.blob.v2"

#: The descriptor kind whose object a row names (`blob.md` § Descriptor Kinds). Every other kind is a file of the table
#: itself or of a base its manifest registers.
EXTERNAL: Final = 3

#: The parts of a descriptor every reader answers a blob with, by which one is told from any other struct: a read's
#: schema marks a nested one in no other way (pylance 15.0.0), and lancedb adds a part of its own.
_DESCRIPTOR: Final = {"kind": pa.uint8(), "position": pa.uint64(), "size": pa.uint64(), "blob_id": pa.uint32(), "blob_uri": pa.string()}

#: What a blob is answered as. The size of an external object its writer recorded none for is null: the descriptor holds 0
#: there, which asks its reader to look the length up (`blob.md` § External Resolution).
_SIZE: Final = pa.field("size", pa.uint64())


def is_blob_field(field: pa.Field) -> bool:
    """True when ``field`` is a Lance blob-v2 column (file format >= 2.2)."""
    if getattr(field.type, "extension_name", None) == BLOB_V2_EXTENSION_NAME:
        return True
    metadata = field.metadata or {}
    return metadata.get(b"ARROW:extension:name") == BLOB_V2_EXTENSION_NAME.encode()


def _is_list(t: pa.DataType) -> bool:
    return pa.types.is_list(t) or pa.types.is_large_list(t)


def holds_blob(field: pa.Field) -> bool:
    """Whether ``field`` is a blob column or holds one at any depth."""
    if is_blob_field(field):
        return True
    if pa.types.is_struct(field.type):
        return any(holds_blob(child) for child in field.type)
    return _is_list(field.type) and holds_blob(field.type.value_field)


def blobs_sized[Read: (pa.Table, pa.RecordBatch)](read: Read) -> Read:
    """``read``, rows as Lance or lancedb answers them, with each blob in them, at whatever depth, as its size alone
    (:data:`_SIZE`)."""
    for index, field in enumerate(read.schema):
        if _describes(field.type):
            held, told = read.column(index), _sized_type(field.type)
            cells = pa.chunked_array([_sized(chunk) for chunk in held.chunks], told) if isinstance(held, pa.ChunkedArray) else _sized(held)
            read = read.set_column(index, pa.field(field.name, told), cells)
    return read


def _is_descriptor(t: pa.DataType) -> bool:
    return pa.types.is_struct(t) and _DESCRIPTOR.items() <= {part.name: part.type for part in t}.items()


def _describes(t: pa.DataType) -> bool:
    """Whether a value of type ``t`` is a blob's descriptor or holds one."""
    if pa.types.is_struct(t):
        return _is_descriptor(t) or any(_describes(part.type) for part in t)
    return _is_list(t) and _describes(t.value_type)


def _sized_type(t: pa.DataType) -> pa.DataType:
    """The type a value of type ``t`` is answered as."""
    if _is_descriptor(t):
        return pa.struct([_SIZE])
    if not _describes(t):
        return t
    if pa.types.is_struct(t):
        return pa.struct([_sized_field(part) for part in t])
    item = _sized_field(t.value_field)
    return pa.large_list(item) if pa.types.is_large_list(t) else pa.list_(item)


def _sized_field(field: pa.Field) -> pa.Field:
    return pa.field(field.name, _sized_type(field.type), field.nullable, None if _describes(field.type) else field.metadata)


def _sized(values: pa.Array) -> pa.Array:
    """``values`` as :func:`_sized_type` of their type."""
    if _is_descriptor(values.type):
        # A null blob's parts are read as nulls, so its kind is null whether the descriptor or its kind says so.
        kind, size = (pc.call_function("struct_field", [values], pc.StructFieldOptions(name)) for name in ("kind", "size"))
        external = pc.call_function("equal", [kind, pa.scalar(EXTERNAL, kind.type)])
        unknown = pc.call_function("and", [external, pc.call_function("equal", [size, pa.scalar(0, size.type)])])
        told = pc.call_function("if_else", [unknown, pa.scalar(None, size.type), size])
        return pa.StructArray.from_arrays([told], fields=[_SIZE], mask=kind.is_null())
    if not _describes(values.type):
        return values
    made = _sized_type(values.type)
    if pa.types.is_struct(values.type):
        return pa.StructArray.from_arrays([_sized(values.field(i)) for i in range(values.type.num_fields)], fields=list(made), mask=values.is_null())
    # The list's own validity and offsets stand over its items sized, wherever in its buffers this chunk begins.
    return pa.Array.from_buffers(made, len(values), values.buffers()[:2], values.null_count, values.offset, children=[_sized(values.values)])
