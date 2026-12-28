"""Complete a search's hits with where each came from, its document's fields and its caption."""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING

import pyarrow as pa

from search.services.constants import REPRESENTATIVE_FRAME_INDEX
from workbench.arrow_answers import compute, constant, key_of, take_matching
from workbench.lancekit.capability_tables import FRAME_INDEX
from workbench.lancekit.cells import as_it_is, joined_chars, read_found, shortened
from workbench.lancekit.descriptor import HIT_SEARCH
from workbench.lancekit.document_fields import attach_document_fields
from workbench.lancekit.predicate import and_, eq, one_of


if TYPE_CHECKING:
    from collections.abc import Sequence

    import lance

    from search.services.target import SearchTarget

logger = logging.getLogger(__name__)

#: The column that names a hit's dataset.
DATASET = "_dataset"


def postprocess_hits(raw: pa.Table, target: SearchTarget) -> pa.Table:
    """``raw`` with the columns every hit is answered with: its dataset, its search, its document's fields and its caption.

    Document fields or captions that cannot be read are logged and left out, and the hits are answered without them. A table
    with no columns, from a search that had nothing to run, is returned as it is.
    """
    if raw.num_rows == 0 and not raw.column_names:
        return raw
    if target.alignments_column and target.alignments_column in raw.column_names and target.alignments_column != "alignments":
        raw = raw.rename_columns(["alignments" if name == target.alignments_column else name for name in raw.column_names])
    raw = constant(constant(raw, DATASET, target.dataset_id), HIT_SEARCH, target.table_name)
    if target.documents is not None:
        try:
            raw = attach_document_fields(target.documents, target.doc_key, target.document_fields, raw)
        except Exception:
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
    """``hits`` with the ``caption`` of each row's representative frame, or unchanged where there are none to read.

    A read that fails is logged, and the hits are answered without captions.
    """
    if hits.num_rows == 0 or frames is None or caption_column not in frames.schema.names or any(k not in hits.column_names for k in key_fields):
        return hits
    # The first field alone is asked for, the document's where it is one of them, and the whole keys are matched below. For
    # 100 hits over 150,000 frames that took 10 ms, where an OR of the whole keys took 42 (pylance 15.0.0, 2026-12-22).
    doc_field = key_fields[0]
    try:
        docs = compute("unique", hits.column(doc_field).drop_null()).to_pylist()
        wanted = and_(one_of(frames.schema.field(doc_field), docs), eq(FRAME_INDEX, REPRESENTATIVE_FRAME_INDEX))
        columns = {name: as_it_is(name) for name in (*key_fields, caption_column)}
        rows = read_found(frames, columns, shortened(joined_chars(hits.num_rows, 1), each="each caption"), found_by=[doc_field], filter=wanted)
    except Exception:
        logger.warning("caption scan failed; %d hits answer without a caption", hits.num_rows, exc_info=True)
        return hits
    captions = take_matching(hits, key_of(hits, key_fields), rows, key_of(rows, key_fields)).column(caption_column)
    index = hits.schema.get_field_index("caption")
    field = pa.field("caption", captions.type)
    return hits.set_column(index, field, captions) if index >= 0 else hits.append_column(field, captions)
