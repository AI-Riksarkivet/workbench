"""The points of a space, as the map draws them: what a space's chunks read, and their Arrow IPC encoding
(the README's § The wire).

Rows of the projected columns become one Arrow IPC stream: float16 or float32 coordinates, the keys, each point's
``_rowid`` and a few ``DICTIONARY<int32, utf8>`` columns to colour by, each dictionary the chunk's own.
"""

from __future__ import annotations

import json
from collections import Counter
from collections.abc import Mapping
from pathlib import Path
from typing import Final

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
from pydantic import BaseModel, ConfigDict

from lance_atlas.chunks import ColumnGroup
from lance_atlas.errors import SpaceError


#: The most a point is moved for its chunk to go as half floats, as a share of the chunk's extent: a pixel of a map
#: 2,048 of them wide.
_MOVED_MOST: Final = 1 / 2048


def _axis(column: pa.ChunkedArray) -> np.ndarray:
    """One axis of the points, as the map draws them: float16, half the bytes on the wire, where that moves none of them
    past :data:`_MOVED_MOST`, else float32. A projection's values go as the first; metres past float16's 65,504, or the
    degrees within one town, which it does not tell apart, as the second."""
    with np.errstate(over="ignore"):
        exact = column.to_numpy(zero_copy_only=False).astype(np.float32)
        half = exact.astype(np.float16)
    finite = np.isfinite(exact)
    if not finite.any():
        return half
    moved = np.abs(half[finite].astype(np.float32) - exact[finite]).max()
    return half if moved <= np.ptp(exact[finite]) * _MOVED_MOST else exact


def drawn_within(low: float, high: float) -> tuple[float, float] | None:
    """The least and the greatest place a value from ``low`` to ``high`` is drawn at, whichever width its chunk goes as
    (:func:`_axis`): each rounding keeps the order of values. None where float32 holds no such value."""
    with np.errstate(over="ignore"):
        exact = np.array([low, high], np.float32)
        half = exact.astype(np.float16).astype(np.float32)
    if not np.isfinite(exact).all():
        return None
    held = np.where(np.isfinite(half), half, exact)
    return float(min(exact[0], held[0])), float(max(exact[1], held[1]))


def _dictionary(column: pa.ChunkedArray) -> pa.Array:
    """Encode a column as Arrow ``DICTIONARY<int32, utf8>`` — the codes/labels
    split done natively (indices = per-point colour codes, values = labels).

    NULLs are filled to the empty-string label ``""`` first (the frontend
    renders that muted), so the dictionary carries no nulls. ``int32`` indices
    keep the codes in the typed-array range the JS scatter expects.
    """
    if isinstance(column.type, pa.UuidType):  # which Arrow casts to no text
        column = pa.chunked_array([pa.array([None if value is None else str(value) for value in column.to_pylist()], pa.string())])
    filled = pc.fill_null(column.cast(pa.string()), "")
    encoded = filled.combine_chunks().dictionary_encode()
    return encoded.cast(pa.dictionary(pa.int32(), pa.string()))


def _key(column: pa.ChunkedArray) -> pa.Array:
    """A key's values: whole numbers as int32, or as wide as the table holds them where one is past it, and texts as a
    dictionary."""
    if not pa.types.is_integer(column.type):
        return _dictionary(column)
    whole = column.combine_chunks()
    try:
        return whole.cast(pa.int32())
    except pa.ArrowInvalid:
        return whole


def _groups(column: pa.ChunkedArray, name: str) -> pa.Array:
    """The group each point is in as the int32 code the map colours by, -1 where the table names none."""
    try:
        return pc.fill_null(column.combine_chunks().cast(pa.int32()), -1)
    except pa.ArrowInvalid as exc:
        raise SpaceError(f"{name!r} holds a number too large to be a group: the largest an atlas colours by is 2,147,483,647") from exc


def _doc_labels(doc_dict: pa.Array, labels: pa.ChunkedArray | None) -> list[str]:
    """One label per distinct doc, aligned with the ``doc`` dictionary order.

    The map view colours/labels by document using a readable stem rather than
    the hashed doc key. The result is one value per dictionary entry, in
    dictionary order, so the frontend can index it by the same code it uses
    for ``doc``. Shipped in schema metadata (not a column: it has one entry
    per distinct doc, not one per point). A doc's label is its first row's,
    found from the codes without a Python object a row: measured on pylance
    15.0.0 and a table of 1,000,000 rows, a chunk of 32,768 rows built in 31 ms
    when every row's doc and title became a Python string, most of it this.
    """
    if not isinstance(doc_dict, pa.DictionaryArray):
        raise TypeError(f"the doc column is encoded as a dictionary, not {doc_dict.type}")
    keys = doc_dict.dictionary.to_pylist()
    if labels is None:
        return [str(d) for d in keys]
    codes = doc_dict.indices.to_numpy(zero_copy_only=False)
    present, first = np.unique(codes, return_index=True)
    chosen = labels.take(pa.array(first)).to_pylist()
    by_code = {int(code): (Path(str(value)).stem if value else keys[int(code)]) for code, value in zip(present, chosen, strict=True)}
    return [by_code.get(code, str(key)) for code, key in enumerate(keys)]


class Channel(BaseModel):
    """A column the points can be coloured by, and what it is called on the wire."""

    model_config = ConfigDict(frozen=True)

    name: str
    column: str


class Space(BaseModel):
    """A table's rows as points on a map: the columns that place, name and group them.

    Attributes:
        name: What the space is called; part of every chunk's id.
        x: The column of each point's place along the map's width: numbers, or dates.
        y: The one along its height.
        document: The column naming what a point belongs to (a film, a book, or the item itself), sent as ``doc``.
        keys: The further columns that with ``document`` name one point, sent under ``key:`` and their names.
        label: The column a document is called by, where one is; else it is called by its key.
        cluster: The whole-number column of the group each point is in, sent as ``cluster``.
        channels: The columns the points can be coloured by, sent as text under ``channel:`` and their names.
    """

    model_config = ConfigDict(frozen=True)

    name: str = "points"
    x: str
    y: str
    document: str
    keys: tuple[str, ...] = ()
    label: str | None = None
    cluster: str | None = None
    channels: tuple[Channel, ...] = ()


class PointsPlan(BaseModel):
    """What a space's chunks read of one table."""

    model_config = ConfigDict(frozen=True)

    space: Space
    group: ColumnGroup
    read: tuple[str, ...]


class Answer(BaseModel):
    """An Arrow IPC stream as it goes on the wire, and how many rows it holds."""

    model_config = ConfigDict(frozen=True)

    body: bytes
    rows: int


def _places(kind: pa.DataType) -> bool:
    return pa.types.is_integer(kind) or pa.types.is_floating(kind) or pa.types.is_decimal(kind) or pa.types.is_temporal(kind)


#: What a key and a channel are called on the wire, before the name each has: a table's own names and the columns every chunk
#: has (``x``, ``y``, ``rowid``, ``doc``, ``cluster``, a sample's ``fragment`` and ``offset``) are never one.
KEY: Final = "key:"
CHANNEL: Final = "channel:"


def points_plan(space: Space, schema: pa.Schema) -> PointsPlan:
    """What ``space``'s chunks read from a table of ``schema``.

    Raises:
        SpaceError: The table lacks a column the space names, or places its points by one that holds no number, or two
            of its keys, or of its channels, have one name.
    """
    for what, names in (("keys", space.keys), ("channels", [channel.name for channel in space.channels])):
        if twice := [name for name, times in Counter(names).items() if times > 1]:
            raise SpaceError(f"two {what} of the space {space.name!r} are called {', '.join(map(repr, twice))}")
    wanted = [space.document, space.label, *space.keys, space.x, space.y, space.cluster, *(channel.column for channel in space.channels)]
    read = tuple(name for name in dict.fromkeys(wanted) if name is not None)
    if lacking := [name for name in read if name not in schema.names]:
        raise SpaceError(f"the table has no column {', '.join(map(repr, lacking))}, which the space {space.name!r} names")
    for axis in (space.x, space.y):
        if not _places(schema.field(axis).type):
            raise SpaceError(f"{axis!r} holds {schema.field(axis).type}, which places no point: an axis is a column of numbers")
    group = ColumnGroup(
        name=f"atlas:{space.name}",
        # Each column under the role it is read for: two spaces that read the same columns for other roles (a cluster
        # that is also a channel, with and without the cluster role) encode other chunks, so they have other ids.
        columns=(
            *(
                f"{role}={column}"
                for role, column in (("document", space.document), ("label", space.label), ("x", space.x), ("y", space.y), ("cluster", space.cluster))
                if column is not None
            ),
            *(f"{CHANNEL}{channel.name}={channel.column}" for channel in space.channels),
            *(f"{KEY}{key}:{schema.field(key).type}" for key in space.keys),
        ),
        reads=read,
    )
    return PointsPlan(space=space, group=group, read=read)


def stream(table: pa.Table) -> bytes:
    """``table`` as one Arrow IPC stream."""
    sink = pa.BufferOutputStream()
    with pa.ipc.new_stream(sink, table.schema) as writer:
        writer.write_table(table)
    return sink.getvalue().to_pybytes()


def encode_points(plan: PointsPlan, read: pa.Table, *, carried: Mapping[str, pa.Array] | None = None, **metadata: str) -> Answer:
    """Rows (``read``: the plan's columns and ``_rowid``) as the points the map draws: those with both an x and a y, their
    coordinates (:func:`_axis`), the stable ``_rowid`` as ``rowid``, the keys (:func:`_key`), the groups (:func:`_groups`),
    and the doc key and each channel as ``DICTIONARY<int32, utf8>`` of the chunk's own values, with ``docFiles`` in the
    metadata aligned with the ``doc`` dictionary. ``carried`` columns (one value per row of ``read``) travel beside them,
    kept for the same points.

    The metadata says the box the points lie in as drawn (``min_x``, ``min_y``, ``max_x``, ``max_y``: the extremes of the
    values sent, absent where no point has a finite position), so a chunk's box travels with it and the page learns it from
    the chunk itself; ``metadata`` adds to it."""
    space = plan.space
    placed = [pc.call_function("is_valid", [read.column(axis)]) for axis in (space.x, space.y)]
    kept = pc.call_function("and", placed)
    tbl = read.filter(kept)

    doc_dict = _dictionary(tbl.column(space.document))
    doc_files = _doc_labels(doc_dict, tbl.column(space.label) if space.label else None)

    xs, ys = _axis(tbl.column(space.x)), _axis(tbl.column(space.y))
    arrays: list[pa.Array] = [pa.array(xs), pa.array(ys)]
    names: list[str] = ["x", "y"]
    for key in space.keys:
        arrays.append(_key(tbl.column(key)))
        names.append(f"{KEY}{key}")
    # Each point's stable row id, which a selection's rows are read back by.
    arrays.append(tbl.column("_rowid").combine_chunks().cast(pa.int64()))
    names.append("rowid")
    arrays.append(doc_dict)
    names.append("doc")
    if space.cluster is not None:
        arrays.append(_groups(tbl.column(space.cluster), space.cluster))
        names.append("cluster")
    for channel in space.channels:
        arrays.append(_dictionary(tbl.column(channel.column)))
        names.append(f"{CHANNEL}{channel.name}")
    for name, values in (carried or {}).items():
        arrays.append(values.filter(kept.combine_chunks() if isinstance(kept, pa.ChunkedArray) else kept))
        names.append(name)

    # The box of the positions as drawn, so a view that holds a point holds the chunk it lies in.
    finite = np.isfinite(xs) & np.isfinite(ys)
    fx, fy = xs[finite], ys[finite]
    box = {} if fx.size == 0 else {"min_x": float(fx.min()), "min_y": float(fy.min()), "max_x": float(fx.max()), "max_y": float(fy.max())}
    described = {"count": str(tbl.num_rows), "docFiles": json.dumps(doc_files), **{k: repr(v) for k, v in box.items()}, **metadata}
    out_schema = pa.schema(
        [pa.field(n, a.type) for n, a in zip(names, arrays, strict=True)],
        metadata={k.encode(): v.encode() for k, v in described.items()},
    )
    return Answer(body=stream(pa.table(arrays, schema=out_schema)), rows=tbl.num_rows)
