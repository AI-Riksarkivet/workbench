"""Finalize the Arrow a search read into the uniform hit answer.

Renames the hit's alignments column to ``alignments`` (its own type), stamps each hit's provenance, joins the titles and
details only the document table holds, and attaches the representative-frame caption: Arrow operations over the table
read, all keyed on the descriptor's identity fields, every column keeping its table's type.
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING

import pyarrow as pa
import pyarrow.compute as pc

from search.services.constants import REPRESENTATIVE_FRAME_INDEX
from workbench.arrow_answers import compute, constant, key_of, take_matching
from workbench.lancekit.document_fields import attach_document_fields
from workbench.lancekit.read_summary import scan


if TYPE_CHECKING:
    from collections.abc import Sequence

    import lance

    from search.services.target import SearchTarget

logger = logging.getLogger(__name__)

#: How a hit names its dataset and its declared search (`SearchTarget.dataset_id`, `SearchTarget.table_name`).
DATASET = "_dataset"
TABLE = "_table"


def postprocess_hits(raw: pa.Table, target: SearchTarget) -> pa.Table:
    """Finalize hits for the API: the alignments column as ``alignments``, each hit's dataset and search stamped as closed
    text, the titles and details only the document table holds joined on, and each frame's caption attached.

    Every hit carries ``caption`` whenever the dataset declares a caption source. A search that found nothing answers no
    columns.
    """
    if raw.num_rows == 0 and not raw.column_names:
        return raw
    if target.alignments_column and target.alignments_column in raw.column_names and target.alignments_column != "alignments":
        raw = raw.rename_columns(["alignments" if name == target.alignments_column else name for name in raw.column_names])
    # PROVENANCE, stamped in the one funnel every search path returns through. Doing it per
    # search path instead is how one of them (the filter-only browse, say) would quietly ship
    # rows that cannot say where they came from — and nothing would fail until two corpora
    # shared a result list.
    raw = constant(constant(raw, DATASET, target.dataset_id), TABLE, target.table_name)
    if target.documents is not None:
        try:
            raw = attach_document_fields(target.documents, target.doc_key, target.document_fields, raw)
        except Exception:
            # As the captions: the hits are complete without them, and a broken enrichment must not take them down.
            logger.warning("document fields scan failed; %d hits answer without them", raw.num_rows, exc_info=True)
    if target.caption_column:
        raw = attach_captions(
            target.caption_dataset(),
            raw,
            caption_column=target.caption_column,
            key_fields=target.key_fields,
        )
    return raw


def attach_captions(
    frames: lance.LanceDataset | None,
    hits: pa.Table,
    *,
    caption_column: str,
    key_fields: Sequence[str],
) -> pa.Table:
    """``hits`` with ``caption`` from each row's representative frame (frame_idx=0), with the frame table's type.

    Captions live on the frame table, not the row table, so this one filtered
    scan is how the list/table views learn the scene description for every
    mode.

    ABSENCE — no hits, no frame table, no caption column — is answered by the guard below, and it
    is the only thing entitled to answer SILENTLY: a corpus that declares no captions is not a
    fault. A scan that gets past that guard and still fails is a genuine one, so it is logged as
    one. It does not fail the search: the hits are already complete and correct when this runs, and
    a broken enrichment must not take a correct result set down with it (the fused legs in
    ``service._search_all`` raise instead, because THEIR failure changes which rows come back).
    """
    if hits.num_rows == 0 or frames is None or caption_column not in frames.schema.names or any(k not in hits.column_names for k in key_fields):
        return hits
    # One `<doc> IN (...)` scan over the coarse first key field, not a per-hit OR-of-ANDs: DataFusion evaluates a
    # ~100-branch OR predicate row-by-row over every frame (~180ms for a diverse search), whereas IN is a hash-membership
    # scan (~75ms, 2.4x faster, verified identical output). The matched docs' frame-0 rows are over-fetched and the
    # exact keys matched in Arrow below.
    doc_field = key_fields[0]
    try:
        docs = compute("unique", hits.column(doc_field).drop_null()).cast(frames.schema.field(doc_field).type)
        wanted = pc.field(doc_field).isin(docs) & (pc.field("frame_idx") == REPRESENTATIVE_FRAME_INDEX)
        rows = scan(frames, columns=[*key_fields, caption_column], filter=wanted)
    except Exception:
        logger.warning("caption scan failed; %d hits answer without a caption", hits.num_rows, exc_info=True)
        return hits
    captions = take_matching(hits, key_of(hits, key_fields), rows, key_of(rows, key_fields)).column(caption_column)
    index = hits.schema.get_field_index("caption")
    field = pa.field("caption", captions.type)
    return hits.set_column(index, field, captions) if index >= 0 else hits.append_column(field, captions)
