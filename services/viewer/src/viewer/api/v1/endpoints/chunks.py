"""Document-chunk endpoints — a document's ordered chunks + per-chunk alignments.

The row table, identity keys, time columns, body column, and
alignments column all resolved from the dataset descriptor: rows come from
``declared.search.row_table``, ordering is by ``declared.time.start`` (identity
keys as tiebreaker), the body column is ``declared.display.body``, and the
alignments column is the ``alignments`` capability's column part. Sync handlers
→ threadpool (the Lance reads are blocking).
"""

import logging

from fastapi import APIRouter, Response

from viewer.api.security import READS_DATASET, CallerDep
from viewer.schemas.chunks import ChunkAlignments
from viewer.services.alignments import parse_alignments_json
from workbench.arrow_answers import arrow_body, with_metadata
from workbench.exceptions import NotFoundError
from workbench.lancekit.answers import IfNoneMatch, answer_bytes, keyed_reads
from workbench.lancekit.descriptor import Declared
from workbench.lancekit.keys import chunk_key_filter, validate_doc_key
from workbench.lancekit.predicate import eq
from workbench.lancekit.registry import table_dataset
from workbench.media.deps import DatasetParam, StateDep
from workbench.media.state import dataset_handle


logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["chunks"])


def alignments_binding(declared: Declared) -> tuple[str, str] | None:
    """(table, column) of the alignments capability, or None when undeclared."""
    target = declared.capabilities.get("alignments")
    if not target:
        return None
    table, _, column = target.partition(".")
    return (table, column) if column else None


@router.get("/doc-chunks/{doc_id}", dependencies=[READS_DATASET])
def doc_chunks(caller: CallerDep, doc_id: str, state: StateDep, dataset: DatasetParam = None, if_none_match: IfNoneMatch = None) -> Response:
    """A document's chunks, ordered by declared start time, as one Arrow IPC stream with the row table's own types and
    ``doc_id`` in the metadata. One lazy fetch drives both a clickable chunk timeline and (flattened) the player's
    karaoke track: the alignments column rides as ``alignments`` (its own type; absent where none is declared on the row
    table). No vector/_score column is projected, so the plain dataset scan can't hit the FTS/vector _score restriction.
    Tagged by the row table read (`workbench.lancekit.answers`).
    """
    handle = dataset_handle(state, dataset, caller)
    declared = handle.declared
    doc_id = validate_doc_key(declared, doc_id)
    if declared.search is None:
        raise NotFoundError("no row table declared for dataset")
    row_table = declared.search.row_table
    info = handle.descriptor.tables.get(row_table)
    if info is None:
        raise NotFoundError("row table missing from dataset")
    present = {c.name for c in info.columns}

    identity = declared.identity
    keys = [f for f in identity.key_fields if f != identity.doc_key]
    time_cols = [declared.time.start, declared.time.end] if declared.time else []
    align = alignments_binding(declared)
    align_col = align[1] if align is not None and align[0] == row_table else None
    wanted = [*keys, *time_cols, declared.display.body, align_col]
    columns = [c for c in dict.fromkeys(wanted) if c is not None and c in present]

    opened, key = keyed_reads(handle, [row_table], "doc-chunks", doc_id)

    def build() -> bytes:
        rows = opened[row_table].to_table(columns=columns, filter=eq(identity.doc_key, doc_id))
        # Order by the contract field (declared start time) directly — key fields are
        # source-assigned ids, not sequential indexes, so they are only the stable
        # tiebreaker for chunks that share a start.
        sort_cols = [c for c in [*time_cols[:1], *keys] if c in columns]
        if sort_cols:
            rows = rows.sort_by([(c, "ascending") for c in sort_cols])
        if align_col is not None and align_col != "alignments":
            rows = rows.rename_columns(["alignments" if name == align_col else name for name in rows.column_names])
        return arrow_body(with_metadata(rows, doc_id=doc_id))

    return answer_bytes(state.answers, key, if_none_match, build)


@router.get("/chunk-alignments/{doc_id}/{group_id}/{chunk_id}", dependencies=[READS_DATASET])
def chunk_alignments(
    caller: CallerDep,
    doc_id: str,
    group_id: int,
    chunk_id: int,
    state: StateDep,
    dataset: DatasetParam = None,
) -> ChunkAlignments:
    """Per-token alignments for one chunk — lazy-fetched by the player when a hit is
    opened. Search results omit the multi-KB alignments blob (it was ~93% of the
    payload and only the selected hit renders it), so the player fetches the real
    array here on demand. The path params map positionally onto the descriptor's
    identity key fields (doc key first); no alignments capability → always ``[]``.
    """
    handle = dataset_handle(state, dataset, caller)
    declared = handle.declared
    doc_id = validate_doc_key(declared, doc_id)
    binding = alignments_binding(declared)
    if binding is None:
        return ChunkAlignments()
    table, column = binding
    info = handle.descriptor.tables.get(table)
    if info is None or info.column(column) is None:
        return ChunkAlignments()
    found = table_dataset(handle, table).to_table(columns=[column], filter=chunk_key_filter(declared, doc_id, (group_id, chunk_id)), limit=1)
    return ChunkAlignments(alignments=parse_alignments_json(found.column(column)[0].as_py()) if found.num_rows else [])
