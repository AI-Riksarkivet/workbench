"""Runtime table/schema/index discovery — the *discovered* half of the descriptor.

Everything here is mechanical fact read from an opened Lance table (LANCE_MEDIA_MERGE §4.2): vector columns are
FixedSizeList<float> (dim = pyarrow ``list_size``), blob columns carry the ``lance.blob.v2`` extension, and indexes come
from ``ds.describe_indices()``, with the language a full-text index tokenizes in and the metric a vector index ranks
by. A table's unenforced primary key is its fields' ``lance-schema:unenforced-primary-key`` metadata
(`lance_docs/lance/format/table/index.md` § Unenforced Primary Key). Which tables a dataset has is the catalog's answer
(ListTables), read by the registry. No corpus knowledge lives here.
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

import lance
import pyarrow as pa
from pydantic import BaseModel, ValidationError

from workbench.lancekit.blobs import is_blob_field


if TYPE_CHECKING:
    from lance.lance import IndexDescription


def is_text_type(data_type: pa.DataType) -> bool:
    """Whether a column of ``data_type`` holds text: ``string``, ``large_string`` or ``string_view``, or a dictionary of
    one, whose values are its names (a published label's class is one); a reader reads each as text."""
    values = data_type.value_type if pa.types.is_dictionary(data_type) else data_type
    return pa.types.is_string(values) or pa.types.is_large_string(values) or pa.types.is_string_view(values)


class ColumnInfo(BaseModel):
    name: str
    arrow_type: str
    nullable: bool
    vector_dim: int | None = None
    is_blob: bool = False
    #: Whether the column holds text (:func:`is_text_type`), a dictionary of names among it.
    text: bool = False


class IndexInfo(BaseModel):
    name: str
    index_type: str
    columns: list[str]
    #: The language a full-text index tokenizes in, as the index states it.
    language: str | None = None
    #: The distance a vector index ranks by (``cosine``, ``l2``, ``dot``), as the index states it.
    metric: str | None = None


class TableInfo(BaseModel):
    name: str
    row_count: int
    version: int
    columns: list[ColumnInfo]
    indexes: list[IndexInfo]
    #: The columns of the table's unenforced primary key, in key order; empty for a table created with none.
    primary_key: list[str] = []
    #: A vector column's source column, as LanceDB's ``embedding_functions`` schema key names it: a hint a writer may
    #: have left, never a fact Lance states.
    embedding_sources: dict[str, str] = {}

    def column(self, name: str) -> ColumnInfo | None:
        return next((c for c in self.columns if c.name == name), None)


def _column_info(field: pa.Field) -> ColumnInfo:
    dim: int | None = None
    if pa.types.is_fixed_size_list(field.type) and pa.types.is_floating(field.type.value_type):
        dim = field.type.list_size
    return ColumnInfo(
        name=field.name,
        arrow_type=str(field.type),
        nullable=field.nullable,
        vector_dim=dim,
        is_blob=is_blob_field(field),
        text=is_text_type(field.type),
    )


_PRIMARY_KEY = b"lance-schema:unenforced-primary-key"
_PRIMARY_KEY_POSITION = b"lance-schema:unenforced-primary-key:position"
_EMBEDDING_FUNCTIONS = b"embedding_functions"


def _primary_key(schema: pa.Schema) -> list[str]:
    """The key's fields: those with an explicit position first, by it, then the rest in schema order (the spec orders those
    by field id, which a top-level schema's order follows)."""
    marked = [(i, f) for i, f in enumerate(schema) if (f.metadata or {}).get(_PRIMARY_KEY, b"").decode().lower() in ("true", "1", "yes")]

    def order(entry: tuple[int, pa.Field]) -> tuple[int, int]:
        position = (entry[1].metadata or {}).get(_PRIMARY_KEY_POSITION, b"").decode()
        return (0, int(position)) if position.isdigit() else (1, entry[0])

    return [f.name for _, f in sorted(marked, key=order)]


class _EmbeddingFunction(BaseModel):
    """One entry of LanceDB's ``embedding_functions`` key, as far as it is read: which column a vector column embeds."""

    source_column: str
    vector_column: str


def _embedding_sources(schema: pa.Schema) -> dict[str, str]:
    """Each vector column's source column from LanceDB's key; a key no reader here can parse is read as no hint."""
    raw = (schema.metadata or {}).get(_EMBEDDING_FUNCTIONS)
    if not raw:
        return {}
    try:
        entries = json.loads(raw)
        found = [_EmbeddingFunction.model_validate(entry) for entry in entries] if isinstance(entries, list) else []
    except (ValueError, ValidationError):
        return {}
    names = set(schema.names)
    return {e.vector_column: e.source_column for e in found if {e.vector_column, e.source_column} <= names}


def _index_info(ix: IndexDescription) -> IndexInfo:
    details = ix.details if isinstance(ix.details, dict) else {}
    language, metric = details.get("language"), details.get("metric_type")
    return IndexInfo(
        name=ix.name,
        index_type=_index_type(ix.type_url),
        columns=list(ix.field_names),
        language=language if isinstance(language, str) else None,
        metric=metric.lower() if isinstance(metric, str) else None,
    )


def _index_type(type_url: str) -> str:
    """Index kind from the proto type_url tail (`/lance.table.BTreeIndexDetails` → `BTree`).

    Vector indexes collapse to the generic `Vector` (the type URL does not name the algorithm, e.g. IVF_PQ) —
    display-only downstream, validated as an opaque string.
    """
    return type_url.rsplit(".", 1)[-1].removesuffix("IndexDetails") or "?"


def dataset_info(ds: lance.LanceDataset, name: str) -> TableInfo:
    """Introspect one already-opened Lance table, however it was opened (a URI, or a namespace on a vended credential)."""
    schema = ds.schema
    return TableInfo(
        name=name,
        row_count=ds.count_rows(),
        version=ds.version,
        columns=[_column_info(f) for f in schema],
        indexes=[_index_info(ix) for ix in ds.describe_indices()],
        primary_key=_primary_key(schema),
        embedding_sources=_embedding_sources(schema),
    )
