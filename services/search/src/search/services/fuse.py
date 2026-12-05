"""Reciprocal-rank fusion across corpora.

Searching several corpora at once is easy; RANKING the result is not. BM25 is normalised per index
and vector distances depend on the space, so `_score` from corpus A and `_score` from corpus B are
not comparable — sorting a merged list by them produces an ordering that looks authoritative and
means nothing.

RRF is the standard answer and the one chosen here: it throws the scores away and fuses by RANK.

    rrf(d) = Σ  1 / (k + rank_i(d))
             i

Only the ORDER within each list is used, which is the only thing that survives the comparison. A
document that no corpus ranked contributes nothing; one that several rank highly compounds.

`k` damps the top of each list so a single first place cannot dominate a document that several
sources agree on. 60 is the value from the original Cormack et al. paper and the one Lance, Elastic
and Weaviate all default to — worth keeping unless there is a measured reason to move it, because a
tuned constant nobody remembers tuning is worse than a published one.
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence

import pyarrow as pa
import pyarrow.compute as pc

from workbench.arrow_answers import compute


#: The rank-damping constant. See the module docstring for why 60 and why it is not tuned here.
DEFAULT_K = 60

#: Where the fused score lands on each hit. Named distinctly from `_score` on purpose: a consumer
#: must be able to tell a fused ordering from a single-corpus one, because only the former is
#: comparable across corpora and only the latter carries the engine's own relevance number.
RRF_SCORE = "_rrf"

#: The provenance column a hit names its dataset by (`postprocess.postprocess_hits`).
DATASET = "_dataset"

#: What separates an identity's fields, and what stands for a null one and for one a list lacks, in its one text value (ASCII control
#: characters, which no key segment the services name holds).
_SEPARATOR = "\x1f"
_NULL = "\x00"
_MISSING = "\x00\x01"


def _identity_fields(tables: Sequence[pa.Table], key_fields: Sequence[str]) -> list[str]:
    """What makes two hits the SAME document.

    `_dataset` YES, `_table` NO, and the asymmetry is the whole design:

    - Across CORPORA a shared key is coincidence. `doc_id` is namespaced per corpus, so two rows with
      the same id are different things; merging them would drop one and attribute the other to the
      wrong corpus.
    - Across TABLES of ONE corpus it is the same document seen twice. `pages` and `lines` index the
      same material at different granularities, so a document both rank highly is genuine agreement —
      and that agreement is exactly what fusion exists to reward.

    Including `_table` here would make nothing ever compound, which quietly degenerates RRF into
    rank-interleaving — the option that was explicitly NOT chosen. A leg of one corpus names no dataset yet (it is
    stamped after fusion), so `_dataset` is part of the identity where every list carries it.
    """
    named = bool(tables) and all(DATASET in t.column_names for t in tables)
    return [*([DATASET] if named else []), *key_fields]


def _identity(table: pa.Table, fields: Sequence[str]) -> pa.Array | pa.ChunkedArray:
    """One text value per hit naming its identity ``fields`` together, a null field and a field its list does not have
    each a value of its own: two hits alike but for a field one of them leaves null are different documents, and two that
    both leave it null are one. Corpora fused together may each be keyed by fields the others lack, and ``_dataset`` in
    the identity keeps their hits apart."""
    parts = [table.column(field).cast(pa.string()) if field in table.column_names else pa.array([_MISSING] * table.num_rows, pa.string()) for field in fields]
    return compute("binary_join_element_wise", *parts, _SEPARATOR, options=pc.JoinOptions(null_handling="replace", null_replacement=_NULL))


def _typed_apart(tables: Sequence[pa.Table]) -> list[pa.Table]:
    """``tables`` with each column that two of them type differently answered as a dense union of its types, one child
    per type (named by it), each table's cells in its own type's child: corpora are written by different pipelines, so a
    shared column name promises nothing about its type (a year as ``int64`` in one corpus and as text in another), and
    neither a cast nor a promotion may change what a corpus holds. A column of nulls alone (``null``-typed) agrees with
    any type, as does a column a table lacks; both are nulls of the fused type.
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
    """``column`` as a dense union of ``types``: every cell in its own type's child (a ``null``-typed column's in the
    first child, as nulls of that type)."""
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
    """Fuse ranked tables (each one leg's or one corpus's hits) into ONE ordering, as Arrow operations over them.

    Each input must already be ordered best-first — that ordering is the entire signal. Equal scores
    are ordered by what a person would rank them by: the better best rank in any one list, then the
    earlier list (the order the caller gave them: the keyword leg before the vector legs, the corpora
    as requested), then the identity, so the result is deterministic: an unstable order across
    identical requests makes pagination lie, and it is the kind of bug that only shows up under load.

    A document's row is its first occurrence (within one corpus a document appears once, and across corpora the
    identity separates them); its columns are every list's, null where its list had none, each with its own type where
    the lists type it alike and as a union of their types where they do not (:func:`_typed_apart`).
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
