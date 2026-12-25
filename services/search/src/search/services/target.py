"""What one search reads: the tables, columns and bindings its dataset's descriptor names, opened and resolved."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, ConfigDict

from search.services.constants import DURATION_COLUMN
from search.services.spec import SearchMode
from workbench.exceptions import NotFoundError, ValidationError
from workbench.lancekit import column_kinds as kinds
from workbench.lancekit.capability_tables import topic_layer_columns
from workbench.lancekit.descriptor import Declared, FtsBinding, VectorBinding
from workbench.lancekit.document_fields import document_only_fields
from workbench.lancekit.introspect import TableInfo
from workbench.lancekit.registry import DatasetHandle


# The capability that names a table's word timings, as ``table.column``.
_ALIGNMENTS_CAPABILITY = "alignments"


def hit_columns(declared: Declared, row_info: TableInfo) -> list[str]:
    """The columns a hit is read with: its key, its time bounds and duration, and the declared body, caption, title and
    metadata.

    Only columns the table holds are named, so a declared one it lacks does not fail the read, and none of plain bytes,
    which a list of hits shows as nothing: read, each hit would carry its whole picture.
    """
    display = declared.display
    wanted = declared.identity.item_fields
    if declared.time is not None:
        wanted += [declared.time.start, declared.time.end]
    wanted.append(DURATION_COLUMN)
    wanted += [column for column in (display.body, display.caption) if column]
    wanted += display.title
    wanted += [m.field for m in display.metadata]

    live = {c.name for c in row_info.columns if not kinds.PICTURE.holds(c)}
    out: list[str] = []
    for name in wanted:
        if name in live and name not in out:
            out.append(name)
    return out


class SearchTarget(BaseModel):
    """The opened tables of one search, with the names and bindings its legs read them by."""

    model_config = ConfigDict(arbitrary_types_allowed=True)

    #: Stamped on every hit, since hits of several datasets may share one list.
    dataset_id: str
    #: The search's declared name, as ``?table=`` takes it; ``row_table_name`` is the Lance table's.
    table_name: str
    row_table_name: str
    #: The key's fields, the document's first where it is one of them (`attach_captions` narrows its read by the first).
    key_fields: list[str]
    payload_columns: list[str]
    filterable: list[str]
    topic_columns: list[str]
    fts: FtsBinding | None
    #: Whether a phrase can be found: not by a text index that keeps no word positions.
    finds_phrases: bool
    vectors: dict[str, VectorBinding]
    #: The row table's word timings, answered as ``alignments`` where a hit carries them.
    alignments_column: str | None
    #: The frame caption attached to every hit.
    caption_column: str | None
    #: The text the cross-encoder scores a hit by.
    body_column: str | None
    #: The declared titles and details that only the document table, ``documents``, holds.
    document_fields: list[str] = []
    doc_key: str = ""
    documents: Any = None  # lance.LanceDataset
    row_tbl: Any  # lancedb sync Table
    #: ``row_tbl`` as a Lance dataset, at the same version.
    row_ds: Any
    tables: dict[str, Any]  # lancedb tables, the row table's and each vector binding's
    #: ``tables`` as Lance datasets, at the same versions.
    datasets: dict[str, Any] = {}

    def binding(self, mode: str) -> VectorBinding | None:
        """The vector space declared under the key ``mode``, or ``None``."""
        return self.vectors.get(str(mode))

    def caption_dataset(self) -> Any | None:
        """The table that holds ``caption_column``, or ``None`` where the dataset declares none."""
        scene = self.vectors.get(SearchMode.SCENE.value)
        return self.datasets[scene.table] if scene is not None and scene.caption_source else None


def resolve_target(handle: DatasetHandle, table: str | None = None) -> SearchTarget:
    """Open the tables that one of the dataset's declared searches reads.

    ``table`` names the search; ``None`` takes the first declared. A table that does not open fails the search with its own
    reason, whichever way the search ranks: hits found or answered without it would look complete.

    Raises:
        ValidationError: The dataset declares no search, or none of that name, or its row table is not in the catalog.
        VersionGoneError: The read names a version that a table does not hold any more.
    """
    declared = handle.declared
    search = declared.search_named(table)
    if search is None:
        if table is not None:
            known = ", ".join(s.name for s in declared.searches) or "none"
            raise ValidationError(f"dataset declares no searchable table {table!r} — declared: {known}")
        raise ValidationError("dataset has no search bindings")

    # Opened first, since the cached descriptor may describe an earlier version: the open's own facts replace it.
    try:
        row_tbl, row_ds = handle.pinned(search.row_table)
    except NotFoundError as e:
        raise ValidationError("search row table missing from dataset") from e
    handle.sync_table_info(search.row_table, row_ds)
    row_info = handle.descriptor.tables[search.row_table]
    tables: dict[str, Any] = {search.row_table: row_tbl}
    datasets: dict[str, Any] = {search.row_table: row_ds}
    for binding in search.vectors.values():
        if binding.table not in tables:
            tables[binding.table], datasets[binding.table] = handle.pinned(binding.table)

    alignments_column: str | None = None
    alignments_ref = declared.capabilities.get(_ALIGNMENTS_CAPABILITY)
    if alignments_ref:
        alignments_table, _, column = alignments_ref.partition(".")
        # A hit carries only the row table's columns.
        if column and alignments_table == search.row_table:
            alignments_column = column

    scene = search.vectors.get(SearchMode.SCENE.value)
    document_fields = document_only_fields(declared, handle.descriptor.tables, search.row_table)
    documents = handle.pinned(declared.document.table)[1] if document_fields and declared.document is not None else None

    return SearchTarget(
        dataset_id=handle.descriptor.id,
        table_name=search.name,
        row_table_name=search.row_table,
        key_fields=[field for field in declared.identity.item_fields if field in declared.identity.key_fields],
        payload_columns=hit_columns(declared, row_info),
        filterable=list(search.filterable),
        topic_columns=topic_layer_columns([c.name for c in row_info.columns]),
        fts=search.fts,
        finds_phrases=search.fts is None or not any(index.positions is False and index.columns == [search.fts.column] for index in row_info.indexes),
        vectors=dict(search.vectors),
        alignments_column=alignments_column,
        caption_column=scene.caption_source if scene else None,
        body_column=declared.display.body,
        document_fields=document_fields,
        doc_key=declared.identity.doc_key,
        documents=documents,
        row_tbl=row_tbl,
        row_ds=row_ds,
        tables=tables,
        datasets=datasets,
    )
