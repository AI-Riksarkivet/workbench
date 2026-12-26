"""Diarization endpoint — serve a recording's speaker turns for the player timeline.

The turns table's name comes from the descriptor's ``diarization`` capability. The table is read on demand per request
(never cached at startup), so a diarization rebuild is picked up without restarting the server; an undeclared
capability, an absent table or a document with no turns answers ``built: false``.

No ``from __future__ import annotations`` here: FastAPI introspects these
signatures at runtime, so the annotations stay real objects.
"""

import pyarrow as pa
from fastapi import APIRouter, Response

from viewer.api.dependencies import DocKeyParam
from viewer.api.security import READS_DATASET, CallerDep
from workbench.arrow_answers import arrow_answer, arrow_body, with_metadata
from workbench.lancekit import capability_tables
from workbench.lancekit.answers import IfNoneMatch, answer_bytes, keyed_reads
from workbench.lancekit.cells import ROW_ID, as_it_is, read_found, shortened
from workbench.lancekit.keys import key_is, validate_doc_key
from workbench.lancekit.read_at import AtParam
from workbench.lancekit.read_summary import asked
from workbench.media.deps import DatasetParam, StateDep
from workbench.media.read_route import ReadRoute
from workbench.media.state import dataset_handle


router = APIRouter(prefix="/api", tags=["diarization"], route_class=ReadRoute)

# The turns table's column names are the diarization capability's writer-guaranteed contract (the diarize writer always
# produces exactly these, non-null), NOT corpus schema: one definition, which the descriptor suggestion checks a table by.
_TURN_DOC = capability_tables.TURN_DOC
_TURN_ID = capability_tables.TURN_ID
_TURN_SPEAKER = capability_tables.TURN_SPEAKER
_TURN_START = capability_tables.TURN_START
_TURN_END = capability_tables.TURN_END


def _not_built(doc: str) -> Response:
    """The empty answer for an undeclared capability, a missing table or a document with no turns."""
    return arrow_answer(with_metadata(pa.table({}), built=False, doc_id=doc))


@router.get("/diarization", dependencies=[READS_DATASET])
def get_diarization(
    caller: CallerDep, doc: DocKeyParam, state: StateDep, dataset: DatasetParam = None, at: AtParam = None, if_none_match: IfNoneMatch = None
) -> Response:
    """A recording's speaker turns sorted by start, as one Arrow IPC stream of the turns table's own columns
    (``turn_id``, ``speaker``, ``start``, ``end``, with their types), ``built`` and ``doc_id`` in the metadata;
    ``built: false`` and no columns if absent; tagged by the turns table read (`workbench.lancekit.answers`)."""
    handle = dataset_handle(state, dataset, caller, at=at)
    doc = validate_doc_key(handle.declared, doc)
    target = handle.declared.capabilities.get("diarization")
    if target is None:
        return _not_built(doc)
    table = target.partition(".")[0]
    if handle.missing([table]):
        return _not_built(doc)
    asked(f"turns of {doc}, by start")
    opened, key = keyed_reads(handle, [table], "diarization", doc)
    capability_tables.require_columns(table, int(opened[table].version), opened[table].schema.names, capability_tables.TURN_COLUMNS)

    def build() -> bytes:
        columns = {name: as_it_is(name) for name in (_TURN_ID, _TURN_SPEAKER, _TURN_START, _TURN_END)}
        turns = read_found(opened[table], columns, shortened(), filter=key_is(opened[table].schema, _TURN_DOC, doc)).drop_columns([ROW_ID])
        if turns.num_rows == 0:
            return arrow_body(with_metadata(pa.table({}), built=False, doc_id=doc))
        return arrow_body(with_metadata(turns.sort_by([(_TURN_START, "ascending")]), built=True, doc_id=doc))

    return answer_bytes(state.answers, key, if_none_match, build)
