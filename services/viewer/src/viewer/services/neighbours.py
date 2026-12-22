"""The items of a described dataset nearest one of its items, by the item's own stored vector.

Which vectors: the ones the dataset declares its items are compared in (`workbench.lancekit.nearest.similarity_binding`,
which the annotator's "find similar" reads too), so every list of an item's neighbours is the same list. The question is
the one nearest-neighbour query (`nearest.vector_search`), seeded with the vector the item's row holds: no model is asked.

WHAT THE DISTANCE IS is never assumed. A vector index ranks by the distance it was built for alone, and its manifest says
which (`workbench.lancekit.introspect.IndexInfo.metric`), so an indexed column is asked in its index's own; asked in
another, Lance reads every vector instead. A column with no index is compared in cosine, as every search of it is. The
answer names it (:class:`Compared`), and each neighbour carries Lance's number unchanged: ``cosine`` is 1 less the cosine
of the angle, 0 to 2; ``l2`` the SQUARED Euclidean distance (`lance_docs/lance/guide/vector_search.md`); ``dot`` 1 less the
dot product, which may be below 0 (measured on pylance 15.0.0).

COST. Vectors an index does not cover are read whole and compared one by one, so that read is judged before it runs by
the bound a filter with no index is (`plain_rows.require_read_within`) and takes its slot and its time
(`plain_rows.in_scan_slot`). What it holds does not grow with a fragment, as a filter's columns do: measured 2026-12-22
with the scan options it runs on, +198 MiB over 250,000 vectors of 768 numbers in one fragment of 732 MiB, +203 over the
same in five, +105 over 1,000,000 of 32: within the slot's reserve (`viewer.core.config.SORT_SLOT_BYTES`).
"""

from __future__ import annotations

import math
import threading
from collections.abc import Sequence
from typing import Final

import lance
import pyarrow as pa
import pyarrow.compute as pc
from pydantic import BaseModel

from viewer.services.plain_rows import ROW_ID, SCAN_OPTIONS, VECTOR_INDEX, in_scan_slot, require_read_within
from workbench.arrow_answers import compute, key_of
from workbench.build_slots import BuildSlots
from workbench.lancekit.descriptor import Declared, EmbeddingBinding
from workbench.lancekit.introspect import TableInfo
from workbench.lancekit.keys import row_key_filter
from workbench.lancekit.nearest import vector_search
from workbench.lancekit.read_summary import scan


#: The most neighbours one item answers.
MAX_NEIGHBOURS: Final = 100
#: What a column with no index is compared in: the distance every search of it asks for (`nearest.vector_search`).
UNINDEXED_METRIC: Final = "cosine"
#: What a scan refused past its bound is told would help.
_HELPS: Final = "a vector index on the column would answer it"


class Compared(BaseModel):
    """How an item's neighbours were found, beside them in the answer's metadata."""

    #: ``<table>.<column>``, and the model that made the vectors, as the dataset declares it.
    vectors: str | None = None
    model: str | None = None
    #: What each ``_distance`` is: ``cosine``, ``l2`` or ``dot``.
    metric: str | None = None
    #: Whether an index ranked them; else every vector was compared.
    indexed: bool = False
    #: Why there is none to list, where there is nothing to compare by: a state of the dataset, not a refused request.
    why: str | None = None


class Found(BaseModel):
    """The rows of the vectors' table nearest an item, nearest first: the key fields it holds and ``_distance``."""

    model_config = {"arbitrary_types_allowed": True}

    rows: pa.Table
    compared: Compared


def key_fields_in(declared: Declared, schema: pa.Schema) -> list[str]:
    """The identity's fields a table names its rows by: every one, or all but the doc key."""
    return [field for field in declared.identity.key_fields if field in schema.names]


def nearest_to(
    ds: lance.LanceDataset,
    info: TableInfo,
    declared: Declared,
    binding: EmbeddingBinding,
    key: Sequence[str],
    n: int,
    slots: BuildSlots,
    stop: threading.Event | None = None,
) -> Found | None:
    """The at most ``n`` items nearest the one ``key`` names, itself left out, each once at its nearest; None where the
    item holds no vector to compare by.

    Raises:
        ValidationError: The vectors no index covers are more than a scan may read (`plain_rows.require_read_within`).
        BuildsBusy: They are scanned, and every scan slot is taken.
        ServiceUnavailableError: The scan ran past its time.
    """
    fields = key_fields_in(declared, ds.schema)
    own = row_key_filter(declared, ds.schema, key, held_only=True)
    seed = _vector(ds, binding.column, own)
    if seed is None:
        return None
    index = next((i for i in info.indexes if i.index_type == VECTOR_INDEX and i.columns == [binding.column] and i.metric), None)
    metric = index.metric if index is not None and index.metric else UNINDEXED_METRIC
    left = info.row_count if index is None else index.unindexed_rows
    if left:
        require_read_within(ds, {binding.column: left}, doing="finding an item's neighbours", may="a scan may read", helps=_HELPS)

    def ask() -> pa.Table:
        # One more than asked for: the item is its own nearest row, and is left out.
        return vector_search(ds, seed, binding.column, payload_columns=fields, n=n + 1, where=None, metric=metric, scan={"with_row_id": True, **SCAN_OPTIONS})

    ranked = in_scan_slot(slots, stop, lambda _: ask(), doing="finding an item's neighbours", helps=_HELPS) if left else ask()
    values = dict(zip(declared.identity.key_fields, key, strict=True))
    seen = {tuple(values[field] for field in fields)}
    keep: list[int] = []
    for i, row in enumerate(ranked.select(fields).to_pylist()):
        named = tuple(str(row[field]) for field in fields)
        if named not in seen and len(keep) < n:
            seen.add(named)
            keep.append(i)
    compared = Compared(vectors=f"{binding.table}.{binding.column}", model=binding.model, metric=metric, indexed=left == 0)
    return Found(rows=ranked.take(pa.array(keep, pa.int64())), compared=compared)


def _vector(ds: lance.LanceDataset, column: str, own: str) -> list[float] | None:
    """The vector the row ``own`` admits holds, or None: no row, none stored, or one holding a value that is no number."""
    read = scan(ds, columns=[column], filter=own, limit=1).column(column)
    if len(read) == 0 or not read[0].is_valid:
        return None
    vector = [float(x) if x is not None else math.nan for x in read[0].as_py()]
    return vector if vector and all(math.isfinite(x) for x in vector) else None


def in_order(hits: pa.Table, found: pa.Table, fields: Sequence[str]) -> pa.Table:
    """``hits``, the rows ``found`` names, in ``found``'s order with its ``_distance``; one ``hits`` lacks is left out."""
    at = compute("index_in", key_of(found, fields).combine_chunks(), options=pc.SetLookupOptions(value_set=key_of(hits, fields).combine_chunks()))
    present = at.is_valid()
    return hits.take(at.filter(present)).append_column("_distance", found.column("_distance").filter(present))


__all__ = ["MAX_NEIGHBOURS", "ROW_ID", "Compared", "Found", "in_order", "key_fields_in", "nearest_to"]
