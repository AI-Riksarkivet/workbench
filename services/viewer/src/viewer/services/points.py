"""The atlas's points, as chunks: what each chunk of a space reads, and its Arrow IPC encoding (`docs/design/data-path.md` §8).

Descriptor-driven: the space's x/y/cluster columns and source table come from ``declared.atlas``, the
per-point keys from ``declared.identity``, the categorical colour channels from
``declared.search.filterable`` (those that exist on the space's table), and the
per-doc labels (``docFiles`` metadata) from the first ``declared.display.title``
field present on the table. Pure data path (no HTTP): a chunk's rows of the
projected columns encoded as one Apache Arrow IPC stream (float16 coords + int keys
+ a few ``DICTIONARY<int32, utf8>`` colour columns, each dictionary the chunk's own),
with what the manifest lists of it (:class:`PointsChunk`). :mod:`viewer.api.v1.endpoints.atlas`
wires this to the ``/api/atlas`` routes and keeps each chunk by its id.
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
from pydantic import BaseModel, ConfigDict

from viewer.services.find_fetch import ColumnGroup
from workbench.arrow_answers import compute
from workbench.arrow_ipc import encode_arrow_stream
from workbench.exceptions import ValidationError
from workbench.lancekit.descriptor import AtlasSpace, Declared


def _dictionary(column: pa.ChunkedArray) -> pa.Array:
    """Encode a column as Arrow ``DICTIONARY<int32, utf8>`` — the codes/labels
    split done natively (indices = per-point colour codes, values = labels).

    NULLs are filled to the empty-string label ``""`` first (the frontend
    renders that muted), so the dictionary carries no nulls. ``int32`` indices
    keep the codes in the typed-array range the JS scatter expects.
    """
    filled = pc.fill_null(column.cast(pa.string()), "")
    encoded = filled.combine_chunks().dictionary_encode()
    return encoded.cast(pa.dictionary(pa.int32(), pa.string()))


def _label_field(declared: Declared, present: set[str]) -> str | None:
    """The per-doc label source: first declared title field on this table that
    isn't the doc key itself (None → the doc key doubles as the label)."""
    doc_key = declared.identity.doc_key
    return next((f for f in declared.display.title if f != doc_key and f in present), None)


def _doc_labels(doc_dict: pa.Array, doc_values: list[str], label_values: list[str | None] | None) -> list[str]:
    """One label per distinct doc, aligned with the ``doc`` dictionary order.

    The map view colours/labels by document using a readable stem rather than
    the hashed doc key. The result is one value per dictionary entry, in
    dictionary order, so the frontend can index it by the same code it uses
    for ``doc``. Shipped in schema metadata (not a column: it has one entry
    per distinct doc, not one per point).
    """
    labels = doc_dict.dictionary.to_pylist()
    if label_values is None:
        return [str(d) for d in labels]
    first: dict[str, str] = {}
    for d, v in zip(doc_values, label_values, strict=True):
        if d not in first:
            first[d] = Path(str(v)).stem if v else d
    return [first.get(d, d) for d in labels]


def _resolve_channels(space: AtlasSpace, present: set[str]) -> list[tuple[str, str]]:
    """Declared atlas channels resolved to ``(output_name, source_column)`` pairs.

    A ``broadest_prefix`` channel maps to the highest-numbered ``<prefix>N``
    column present (the broadest topic layer — index is data-dependent, so no
    layer literal lives in code). Channels whose source column is absent are
    dropped.
    """
    resolved: list[tuple[str, str]] = []
    for channel in space.channels:
        if channel.column is not None:
            if channel.column in present:
                resolved.append((channel.name, channel.column))
        elif channel.broadest_prefix is not None:
            prefix = channel.broadest_prefix
            layers = sorted(
                (c for c in present if c.startswith(prefix) and c[len(prefix) :].isdigit()),
                key=lambda c: int(c[len(prefix) :]),
            )
            if layers:
                resolved.append((channel.name, layers[-1]))
    return resolved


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
    """One chunk of a space's points: its body, and what the manifest lists of it (its points, their bounding box as
    drawn, and each channel's labels in the order the chunk's own dictionary holds them)."""

    model_config = ConfigDict(frozen=True)

    body: bytes
    rows: int
    min_x: float
    min_y: float
    max_x: float
    max_y: float
    labels: dict[str, list[str]]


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
    resolved = _resolve_channels(space, present)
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


def encode_points(plan: PointsPlan, schema: pa.Schema, read: pa.Table) -> PointsChunk:
    """One chunk's rows (``read``: the plan's columns and ``_rowid``) as the points the map draws: those with a
    position, float16 coordinates (about 3 significant digits, sub-pixel on a 2,000 px scatter, half the bytes on the wire
    and in the GPU's vertex buffer), integer keys, the stable ``_rowid`` as ``rowid``, and the doc key and each channel as
    ``DICTIONARY<int32, utf8>`` of the chunk's own values, with ``docFiles`` in the metadata aligned with the ``doc``
    dictionary."""
    tbl = read.filter(compute("is_valid", read.column(plan.x)))

    def halves(name: str) -> pa.Array:
        arr = tbl.column(name).to_numpy(zero_copy_only=False).astype(np.float16)
        return pa.array(arr, type=pa.float16())

    def ints(name: str, dtype: pa.DataType) -> pa.Array:
        return tbl.column(name).combine_chunks().cast(dtype)

    doc_dict = _dictionary(tbl.column(plan.doc_key))
    label_values = tbl.column(plan.label_field).to_pylist() if plan.label_field else None
    doc_files = _doc_labels(doc_dict, tbl.column(plan.doc_key).to_pylist(), label_values)

    xs, ys = halves(plan.x), halves(plan.y)
    arrays: list[pa.Array] = [xs, ys]
    names: list[str] = ["x", "y"]
    for key in plan.other_keys:
        arrays.append(ints(key, pa.int32()) if pa.types.is_integer(schema.field(key).type) else _dictionary(tbl.column(key)))
        names.append(key)
    # Each point's stable row id, which a selection's rows are read back by (`POST /api/atlas/chunks`).
    arrays.append(ints("_rowid", pa.int64()))
    names.append("rowid")
    arrays.append(doc_dict)
    names.append("doc")
    if plan.cluster is not None:
        arrays.append(ints(plan.cluster, pa.int32()))
        names.append("cluster")
    labels: dict[str, list[str]] = {}
    for out_name, source_col in plan.channels:
        encoded = _dictionary(tbl.column(source_col))
        labels[out_name] = [str(v) for v in encoded.dictionary.to_pylist()]
        arrays.append(encoded)
        names.append(out_name)

    out_schema = pa.schema(
        [pa.field(n, a.type) for n, a in zip(names, arrays, strict=True)],
        metadata={b"count": str(tbl.num_rows).encode(), b"docFiles": json.dumps(doc_files).encode()},
    )
    body = encode_arrow_stream(pa.table(arrays, schema=out_schema))
    # The box of the positions as drawn (float16), so a view that holds a point holds the chunk it lies in.
    fx = xs.to_numpy(zero_copy_only=False).astype(np.float32)
    fy = ys.to_numpy(zero_copy_only=False).astype(np.float32)
    finite = np.isfinite(fx) & np.isfinite(fy)
    fx, fy = fx[finite], fy[finite]
    empty = fx.size == 0
    return PointsChunk(
        body=body,
        rows=tbl.num_rows,
        min_x=0.0 if empty else float(fx.min()),
        min_y=0.0 if empty else float(fy.min()),
        max_x=0.0 if empty else float(fx.max()),
        max_y=0.0 if empty else float(fy.max()),
        labels=labels,
    )
