"""Fuse ranked lists of hits by reciprocal rank: a hit scores the sum of ``1 / (k + rank)`` over the lists it is in.

Scores of different indexes and vector spaces cannot be compared, so only the order within each list counts.
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence

import pyarrow as pa
import pyarrow.compute as pc

from workbench.arrow_answers import compute


#: The constant the method was proposed with: near the best its authors measured, and not critical.
DEFAULT_K = 60

#: The column of the fused score, beside the ``_score`` or ``_distance`` a hit was ranked by.
RRF_SCORE = "_rrf"

#: The column a hit names its dataset by (`search.services.postprocess`).
DATASET = "_dataset"

#: An identity's values are joined into one text: what stands between two of them, for a null, and for a column a list
#: lacks. They are control characters, so that no ordinary key reads as another's.
_SEPARATOR = "\x1f"
_NULL = "\x00"
_MISSING = "\x00\x01"


def _identity_fields(tables: Sequence[pa.Table], key_fields: Sequence[str]) -> list[str]:
    """The fields that make two hits the same document: the key, and the dataset where every list names one.

    One key in two datasets is two documents. In two tables of one dataset it is one document, whose ranks add up, so the
    table is no part of it.
    """
    named = bool(tables) and all(DATASET in t.column_names for t in tables)
    return [*([DATASET] if named else []), *key_fields]


def _identity(table: pa.Table, fields: Sequence[str]) -> pa.Array | pa.ChunkedArray:
    """One text for each hit, naming its identity ``fields`` together.

    A null and a column the list lacks are each a value of their own, so hits that differ only there stay apart.
    """
    parts = [table.column(field).cast(pa.string()) if field in table.column_names else pa.array([_MISSING] * table.num_rows, pa.string()) for field in fields]
    return compute("binary_join_element_wise", *parts, _SEPARATOR, options=pc.JoinOptions(null_handling="replace", null_replacement=_NULL))


def _typed_apart(tables: Sequence[pa.Table]) -> list[pa.Table]:
    """``tables`` with each column that they type differently as a dense union, one child for each type.

    Different pipelines write different datasets, so one column name may hold integers in one and text in another, and no
    cast may change what a dataset holds. A column of nulls alone agrees with any type.
    """
    held: dict[str, list[pa.DataType]] = {}
    for table in tables:
        for field in table.schema:
            types = held.setdefault(field.name, [])
            if not pa.types.is_null(field.type) and field.type not in types:
                types.append(field.type)
    apart = {name: types for name, types in held.items() if len(types) > 1}
    if not apart:
        return list(tables)
    out: list[pa.Table] = []
    for table in tables:
        for name, types in apart.items():
            index = table.schema.get_field_index(name)
            if index >= 0:
                table = table.set_column(index, pa.field(name, _union_of(types)), _as_union(table.column(index).combine_chunks(), types))
        out.append(table)
    return out


def _union_of(types: Sequence[pa.DataType]) -> pa.DenseUnionType:
    return pa.dense_union([pa.field(str(t), t) for t in types], type_codes=list(range(len(types))))


def _as_union(column: pa.Array, types: Sequence[pa.DataType]) -> pa.UnionArray:
    """``column`` as a dense union of ``types``: its cells in its own type's child, or in the first where it is all nulls."""
    rows = len(column)
    own = 0 if pa.types.is_null(column.type) else types.index(column.type)
    children = [pa.array([], t) for t in types]
    children[own] = pa.nulls(rows, types[own]) if pa.types.is_null(column.type) else column
    codes = pa.array([own] * rows, pa.int8())
    offsets = pa.array(range(rows), pa.int32())
    return pa.UnionArray.from_dense(codes, offsets, children, [str(t) for t in types], list(range(len(types))))


def reciprocal_rank_fusion(
    ranked_lists: Iterable[pa.Table],
    *,
    key_fields: Sequence[str],
    k: int = DEFAULT_K,
    limit: int | None = None,
) -> pa.Table:
    """Fuse tables of hits, each ordered best first, into one table of the best ``limit``.

    Equal scores go first to the hit with the best single rank, then to the one in the earlier list, then by identity, so
    the same lists always fuse to the same order.

    A hit's row is the one from the earliest list that holds it. It has every list's columns, null where its own list had
    none (:func:`_typed_apart` says what a column typed two ways becomes).
    """
    tables = [t for t in ranked_lists if t.num_rows > 0]
    if not tables:
        return pa.table({})
    fields = _identity_fields(tables, key_fields)
    lists = len(tables)
    marked: list[pa.Table] = []
    for position, table in enumerate(tables):
        rank = pa.array(range(table.num_rows), pa.int64())
        marked.append(
            table.append_column("__key", _identity(table, fields))
            .append_column("__order", compute("add", compute("multiply", rank, pa.scalar(lists, pa.int64())), pa.scalar(position, pa.int64())))
            .append_column("__part", compute("divide", pa.scalar(1.0), compute("add", rank, pa.scalar(k + 1, pa.int64())).cast(pa.float64())))
        )
    every = pa.concat_tables(_typed_apart(marked), promote_options="permissive")
    every = every.append_column("__i", pa.array(range(every.num_rows), pa.int64()))
    fused = every.group_by("__key", use_threads=False).aggregate([("__part", "sum"), ("__order", "min"), ("__i", "min")])
    ordered = fused.sort_by([("__part_sum", "descending"), ("__order_min", "ascending"), ("__key", "ascending")])
    if limit is not None:
        ordered = ordered.slice(0, limit)
    hits = every.take(ordered.column("__i_min")).drop_columns(["__key", "__order", "__part", "__i"])
    score = ordered.column("__part_sum")
    index = hits.schema.get_field_index(RRF_SCORE)
    field = pa.field(RRF_SCORE, pa.float64())
    return hits.set_column(index, field, score) if index >= 0 else hits.append_column(field, score)
