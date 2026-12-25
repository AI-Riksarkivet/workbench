"""The atlas's points, as chunks: what each chunk of a space reads, and its Arrow IPC encoding (`docs/design/data-path.md` §8).

Descriptor-driven: the space's x/y/cluster columns and source table come from ``declared.atlas``, the
per-point keys from ``declared.identity``, the categorical colour channels from
``declared.search.filterable`` (those that exist on the space's table), and the
per-doc labels (``docFiles`` metadata) from the first ``declared.display.title``
field present on the table. Pure data path (no HTTP): a chunk's rows of the
projected columns encoded as one Apache Arrow IPC stream (float16 or float32 coords, the
keys and a few ``DICTIONARY<int32, utf8>`` colour columns, each dictionary the chunk's own),
with what the manifest lists of it (:class:`PointsChunk`). :mod:`viewer.api.v1.endpoints.atlas`
wires this to the ``/api/atlas`` routes and keeps each chunk by its id.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from pathlib import Path
from typing import Final

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
from pydantic import BaseModel, ConfigDict

from viewer.services.find_fetch import ColumnGroup
from workbench.arrow_answers import compute
from workbench.arrow_ipc import encode_arrow_stream
from workbench.exceptions import ValidationError
from workbench.lancekit.descriptor import AtlasSpace, Declared
from workbench.lancekit.read_summary import answered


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
        raise ValidationError(f"{name!r} holds a number too large to be a group: the largest an atlas colours by is 2,147,483,647") from exc


def _label_field(declared: Declared, present: set[str]) -> str | None:
    """The per-doc label source: first declared title field on this table that
    isn't the doc key itself (None → the doc key doubles as the label)."""
    doc_key = declared.identity.doc_key
    return next((f for f in declared.display.title if f != doc_key and f in present), None)


def _doc_labels(doc_dict: pa.Array, labels: pa.ChunkedArray | None) -> list[str]:
    """One label per distinct doc, aligned with the ``doc`` dictionary order.

    The map view colours/labels by document using a readable stem rather than
    the hashed doc key. The result is one value per dictionary entry, in
    dictionary order, so the frontend can index it by the same code it uses
    for ``doc``. Shipped in schema metadata (not a column: it has one entry
    per distinct doc, not one per point). A doc's label is its first row's,
    found from the codes without a Python object a row: measured on pylance
    15.0.0 and the scale reading's m1, a chunk of 32,768 rows built in 31 ms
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


class PointsPlan(BaseModel):
    """What a space's chunks read and answer: the group (its id's columns), the columns read, and how each is answered."""

    model_config = ConfigDict(frozen=True)

    group: ColumnGroup
    read: tuple[str, ...]
    doc_key: str
    label_field: str | None
    other_keys: tuple[str, ...]
    cluster: str | None
    channels: tuple[tuple[str, str], ...]
    x: str
    y: str


class PointsChunk(BaseModel):
    """One chunk of a space's points: its body, and how many points it holds (a row with no position is no point)."""

    model_config = ConfigDict(frozen=True)

    body: bytes
    rows: int


def points_plan(declared: Declared, space: AtlasSpace, schema: pa.Schema) -> PointsPlan:
    """What ``space``'s chunks read from a table of ``schema``: the doc key, the first title, the other keys, the
    coordinates, the cluster and the declared channels (the filterable fields where a space declares none)."""
    present = set(schema.names)
    identity = declared.identity
    if identity.doc_key not in present:
        raise ValidationError(f"atlas table lacks the doc key column '{identity.doc_key}'")
    other_keys = tuple(k for k in identity.key_fields if k != identity.doc_key and k in present)
    label_field = _label_field(declared, present)
    cluster = space.cluster if space.cluster in present else None
    resolved = [(channel.name, column) for channel in space.channels if (column := channel.source(present)) is not None]
    if not resolved:
        filterable = declared.search.filterable if declared.search is not None else []
        resolved = [(f, f) for f in filterable if f in present and f != identity.doc_key]
    names = {"x", "y", "rowid", "doc", *other_keys, *(["cluster"] if cluster is not None else [])}
    channels = tuple((out, src) for out, src in resolved if out not in names)
    wanted = [identity.doc_key, label_field, *other_keys, space.x, space.y, cluster, *(src for _, src in resolved)]
    read = tuple(c for c in dict.fromkeys(wanted) if c is not None)
    group = ColumnGroup(
        name=f"atlas:{space.name}",
        columns=(*read, *(f"{out}={src}" for out, src in channels), *(f"{k}:{schema.field(k).type}" for k in other_keys)),
        reads=read,
    )
    return PointsPlan(
        group=group,
        read=read,
        doc_key=identity.doc_key,
        label_field=label_field,
        other_keys=other_keys,
        cluster=cluster,
        channels=channels,
        x=space.x,
        y=space.y,
    )


def encode_points(plan: PointsPlan, read: pa.Table, *, carried: Mapping[str, pa.Array] | None = None, **metadata: str) -> PointsChunk:
    """Rows (``read``: the plan's columns and ``_rowid``) as the points the map draws: those with both an x and a y, their
    coordinates (:func:`_axis`), the stable ``_rowid`` as ``rowid``, the keys (:func:`_key`), the groups (:func:`_groups`),
    and the doc key and each channel as ``DICTIONARY<int32, utf8>`` of the chunk's own values, with ``docFiles`` in the
    metadata aligned with the ``doc`` dictionary. ``carried`` columns (one value per row of ``read``) travel beside them,
    kept for the same points.

    The metadata says the box the points lie in as drawn (``min_x``, ``min_y``, ``max_x``, ``max_y``: the extremes of the
    values sent, absent where no point has a finite position), so a chunk's box travels with it and the page learns it from
    the chunk itself; ``metadata`` adds to it."""
    kept = compute("and", compute("is_valid", read.column(plan.x)), compute("is_valid", read.column(plan.y)))
    tbl = read.filter(kept)

    doc_dict = _dictionary(tbl.column(plan.doc_key))
    doc_files = _doc_labels(doc_dict, tbl.column(plan.label_field) if plan.label_field else None)

    xs, ys = _axis(tbl.column(plan.x)), _axis(tbl.column(plan.y))
    arrays: list[pa.Array] = [pa.array(xs), pa.array(ys)]
    names: list[str] = ["x", "y"]
    for key in plan.other_keys:
        arrays.append(_key(tbl.column(key)))
        names.append(key)
    # Each point's stable row id, which a selection's rows are read back by (`POST /api/atlas/chunks`).
    arrays.append(tbl.column("_rowid").combine_chunks().cast(pa.int64()))
    names.append("rowid")
    arrays.append(doc_dict)
    names.append("doc")
    if plan.cluster is not None:
        arrays.append(_groups(tbl.column(plan.cluster), plan.cluster))
        names.append("cluster")
    for out_name, source_col in plan.channels:
        arrays.append(_dictionary(tbl.column(source_col)))
        names.append(out_name)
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
    answered(tbl.num_rows)
    return PointsChunk(body=encode_arrow_stream(pa.table(arrays, schema=out_schema)), rows=tbl.num_rows)
