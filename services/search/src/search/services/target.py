"""Descriptor → runtime search target: the one place table/column names resolve.

``resolve_target`` turns a :class:`~workbench.lancekit.registry.DatasetHandle`
into a :class:`SearchTarget` holding the opened Lance handles plus every name
the retrieval modules need (key fields, hit projection, bindings). Nothing
downstream of this module reads the descriptor, so the "all corpus knowledge
flows from the descriptor" rule (§4.4) is enforced structurally.
"""

from __future__ import annotations

import logging
from typing import Any

from pydantic import BaseModel, ConfigDict

from search.services.constants import DURATION_COLUMN
from search.services.spec import SearchMode
from workbench.exceptions import NotFoundError, ValidationError
from workbench.lancekit.capability_tables import topic_layer_columns
from workbench.lancekit.descriptor import Declared, FtsBinding, VectorBinding
from workbench.lancekit.document_fields import document_only_fields
from workbench.lancekit.introspect import TableInfo
from workbench.lancekit.read_at import VersionGoneError
from workbench.lancekit.registry import DatasetHandle


logger = logging.getLogger(__name__)

# Capability key naming the per-hit word-timing column ("table.column" target).
_ALIGNMENTS_CAPABILITY = "alignments"


def hit_columns(declared: Declared, row_info: TableInfo) -> list[str]:
    """Derive the hit projection for a row table from its declared roles.

    Identity keys + time bounds (+ the legacy ``duration`` convenience column)
    + display body/title/metadata fields — deduped, and intersected with the
    table's live columns so a declared-but-absent display field can never break
    a ``select``.
    """
    display = declared.display
    wanted: list[str] = list(declared.identity.key_fields)
    if declared.time is not None:
        wanted += [declared.time.start, declared.time.end]
    wanted.append(DURATION_COLUMN)
    if display.body:
        wanted.append(display.body)
    wanted += display.title
    wanted += [m.field for m in display.metadata]

    live = {c.name for c in row_info.columns}
    out: list[str] = []
    for name in wanted:
        if name in live and name not in out:
            out.append(name)
    return out


class SearchTarget(BaseModel):
    """Everything the retrieval modules need, resolved once per request.

    The lancedb/lance handles aren't Pydantic-validatable, hence
    ``arbitrary_types_allowed`` and the ``Any`` slots.
    """

    model_config = ConfigDict(arbitrary_types_allowed=True)

    #: WHERE this hit set came from, stamped onto every row. A hit that does not name its own origin
    #: cannot be rendered once results from two corpora share a list: display fields, media kind and
    #: capabilities are all per-(dataset, table), so the reader would have to assume one — and the
    #: assumption is invisible in the rows.
    dataset_id: str
    #: The DECLARED search name (`Declared.searches[].name`), not the Lance table. It is what
    #: `?table=` carries, so it is what a link back to this hit must say.
    table_name: str
    row_table_name: str
    key_fields: list[str]
    payload_columns: list[str]
    filterable: list[str]
    topic_columns: list[str]
    fts: FtsBinding | None
    vectors: dict[str, VectorBinding]
    # Column popped into each hit's ``alignments`` (None when the capability is
    # absent or points off the row table — hits then carry ``alignments: []``).
    alignments_column: str | None
    # Text column standing in for the scene vector's space (the frame caption);
    # attached to every hit for the list/table views.
    caption_column: str | None
    # The display body column — what the cross-encoder reranker scores.
    body_column: str | None
    #: The declared titles and details only the document table holds (`workbench.lancekit.document_fields`), joined onto
    #: every hit from ``documents``, the document table's dataset; none, and no dataset, where there are none.
    document_fields: list[str] = []
    #: The key a hit names its document by (`Identity.doc_key`).
    doc_key: str = ""
    documents: Any = None  # lance.LanceDataset
    row_tbl: Any  # lancedb sync Table
    #: The row table as a Lance dataset at the version ``row_tbl`` is pinned at, on the caller's lance session
    #: (`workbench.lancekit.registry.DatasetHandle.pinned`).
    row_ds: Any
    tables: dict[str, Any]  # opened lancedb Tables for every vector-binding table
    #: Each of ``tables`` as a Lance dataset at the version its table is pinned at, on the caller's lance session.
    datasets: dict[str, Any] = {}

    def table_for(self, name: str) -> Any | None:
        return self.tables.get(name)

    def binding(self, mode: str) -> VectorBinding | None:
        """The vector binding declared under ``mode`` (a vector-space key), or
        None. ``str`` so any declared embedding key resolves, not just the named
        roles — ``SearchMode`` members are strings, so they still work."""
        return self.vectors.get(str(mode))

    def caption_dataset(self) -> Any | None:
        """The frame table carrying ``caption_column``, as its pinned Lance dataset, or None."""
        scene = self.vectors.get(SearchMode.SCENE.value)
        if scene is None or not scene.caption_source:
            return None
        return self.datasets.get(scene.table)


def resolve_target(handle: DatasetHandle, table: str | None = None) -> SearchTarget:
    """Open the search tables named by ``handle``'s descriptor.

    ``table`` selects one of the corpus's DECLARED searchable tables by name; ``None`` takes the
    default (the first declared). A corpus may declare several — see ``Declared.searches``.

    Raises :class:`ValidationError` (HTTP 400) when the dataset declares no search block, or when
    ``table`` names one it does not declare. Both are client addressing errors, not server faults —
    and the second must NOT fall back to the default: answering from a different table than the one
    asked for is a wrong answer, not a lenient one, and it would be invisible in the results.
    A vector-binding table that fails to open degrades that leg to empty instead of failing every mode.
    """
    declared = handle.declared
    search = declared.search_named(table)
    if search is None:
        if table is not None:
            known = ", ".join(s.name for s in declared.searches) or "none"
            raise ValidationError(f"dataset declares no searchable table {table!r} — declared: {known}")
        raise ValidationError("dataset has no search bindings")

    # Open FIRST, then consult the cached descriptor: the open is ground truth,
    # and syncing it into the cache heals the stale-handle race (a row table
    # rebuilt or created after the dataset was first opened). Only a table the
    # catalog does not hold maps to 400 — a catalog or store outage keeps its own status.
    try:
        row_tbl, row_ds = handle.pinned(search.row_table)
    except NotFoundError as e:
        raise ValidationError("search row table missing from dataset") from e
    handle.sync_table_info(search.row_table, row_ds)
    row_info = handle.descriptor.tables[search.row_table]
    tables: dict[str, Any] = {search.row_table: row_tbl}
    datasets: dict[str, Any] = {search.row_table: row_ds}
    for binding in search.vectors.values():
        if binding.table in tables:
            continue
        try:
            tables[binding.table], datasets[binding.table] = handle.pinned(binding.table)
        except VersionGoneError:
            # The versions the read names are no leg's to drop: the whole read is at them, or refused. Met here only
            # where the answer's key could not be made (`answer_keys.search_key`: the catalog did not answer then), since
            # the key opens every table first.
            raise
        except Exception:
            logger.warning("vector-binding table %s failed to open", binding.table, exc_info=True)

    alignments_column: str | None = None
    alignments_ref = declared.capabilities.get(_ALIGNMENTS_CAPABILITY)
    if alignments_ref:
        # NOT `table`: that parameter is the searchable table the CALLER selected, and rebinding it
        # here left one name meaning two different things in one function.
        alignments_table, _, column = alignments_ref.partition(".")
        # Only a row-table column can ride on hits; a foreign-table target would
        # make the pop strip an unrelated same-named hit field.
        if column and alignments_table == search.row_table:
            alignments_column = column

    scene = search.vectors.get(SearchMode.SCENE.value)
    document_fields = document_only_fields(declared, handle.descriptor.tables, search.row_table)
    documents: Any = None
    if document_fields and declared.document is not None:
        try:
            documents = handle.pinned(declared.document.table)[1]
        except VersionGoneError:
            raise
        except Exception:
            # Decoration: the hits are whole without it, so a document table that fails to open costs these fields only.
            logger.warning("document table %s failed to open", declared.document.table, exc_info=True)
            document_fields = []

    return SearchTarget(
        dataset_id=handle.descriptor.id,
        table_name=search.name,
        row_table_name=search.row_table,
        key_fields=list(declared.identity.key_fields),
        payload_columns=hit_columns(declared, row_info),
        filterable=list(search.filterable),
        topic_columns=topic_layer_columns([c.name for c in row_info.columns]),
        fts=search.fts,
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
