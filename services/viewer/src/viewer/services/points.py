"""The atlas's points, as chunks: what each chunk of a space reads, and its Arrow IPC encoding (`docs/design/data-path.md` §8).

Descriptor-driven: the space's x/y/cluster columns and source table come from ``declared.atlas``, the
per-point keys from ``declared.identity``, the categorical colour channels from
``declared.search.filterable`` (those that exist on the space's table), and the
per-doc labels (``docFiles`` metadata) from the first ``declared.display.title``
field present on the table. Pure data path (no HTTP): a chunk's rows of the
projected columns encoded as one Apache Arrow IPC stream (float16 coords, the keys
and a few ``DICTIONARY<int32, utf8>`` colour columns, each dictionary the chunk's own),
with what the manifest lists of it (:class:`PointsChunk`). :mod:`viewer.api.v1.endpoints.atlas`
wires this to the ``/api/atlas`` routes and keeps each chunk by its id.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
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
from workbench.lancekit.read_summary import answered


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


def encode_points(plan: PointsPlan, schema: pa.Schema, read: pa.Table, *, carried: Mapping[str, pa.Array] | None = None, **metadata: str) -> PointsChunk:
    """Rows (``read``: the plan's columns and ``_rowid``) as the points the map draws: those with a position, float16
    coordinates (about 3 significant digits, sub-pixel on a 2,000 px scatter, half the bytes on the wire and in the GPU's
    vertex buffer), the stable ``_rowid`` as ``rowid``, a key of integers as int32, and the doc key, a key of texts and
    each channel as ``DICTIONARY<int32, utf8>`` of the chunk's own values, with ``docFiles`` in the metadata aligned with the ``doc``
    dictionary. ``carried`` columns (one value per row of ``read``) travel beside them, kept for the same points.

    The metadata says the box the points lie in as drawn (``min_x``, ``min_y``, ``max_x``, ``max_y``: the float16 values'
    extremes, absent where no point has a finite position), so a chunk's box travels with it and the page learns it from
    the chunk itself; ``metadata`` adds to it."""
    kept = compute("is_valid", read.column(plan.x))
    tbl = read.filter(kept)

    def halves(name: str) -> pa.Array:
        arr = tbl.column(name).to_numpy(zero_copy_only=False).astype(np.float16)
        return pa.array(arr, type=pa.float16())

    def ints(name: str, dtype: pa.DataType) -> pa.Array:
        return tbl.column(name).combine_chunks().cast(dtype)

    doc_dict = _dictionary(tbl.column(plan.doc_key))
    doc_files = _doc_labels(doc_dict, tbl.column(plan.label_field) if plan.label_field else None)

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
    for out_name, source_col in plan.channels:
        arrays.append(_dictionary(tbl.column(source_col)))
        names.append(out_name)
    for name, values in (carried or {}).items():
        arrays.append(values.filter(kept.combine_chunks() if isinstance(kept, pa.ChunkedArray) else kept))
        names.append(name)

    # The box of the positions as drawn (float16), so a view that holds a point holds the chunk it lies in.
    fx = xs.to_numpy(zero_copy_only=False).astype(np.float32)
    fy = ys.to_numpy(zero_copy_only=False).astype(np.float32)
    finite = np.isfinite(fx) & np.isfinite(fy)
    fx, fy = fx[finite], fy[finite]
    box = {} if fx.size == 0 else {"min_x": float(fx.min()), "min_y": float(fy.min()), "max_x": float(fx.max()), "max_y": float(fy.max())}
    described = {"count": str(tbl.num_rows), "docFiles": json.dumps(doc_files), **{k: repr(v) for k, v in box.items()}, **metadata}
    out_schema = pa.schema(
        [pa.field(n, a.type) for n, a in zip(names, arrays, strict=True)],
        metadata={k.encode(): v.encode() for k, v in described.items()},
    )
    answered(tbl.num_rows)
    return PointsChunk(body=encode_arrow_stream(pa.table(arrays, schema=out_schema)), rows=tbl.num_rows)
