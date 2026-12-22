"""Diarization endpoint — serve a recording's speaker turns for the player timeline.

The turns table name comes from the descriptor's ``diarization`` capability, the dataset from the
optional ``dataset`` query param, and the ``doc_id`` whitelist from the
descriptor's ``identity.doc_key_pattern``. The table is read on demand per
request (never cached at startup) so a diarization rebuild is picked up
without restarting the server — and an undeclared capability, absent table,
or unknown doc simply returns ``built: false``.

No ``from __future__ import annotations`` here: FastAPI introspects these
signatures at runtime, so the annotations stay real objects.
"""

import re

import pyarrow as pa
from fastapi import APIRouter, Response

from viewer.api.security import READS_DATASET, CallerDep
from workbench.arrow_answers import arrow_answer, arrow_body, with_metadata
from workbench.exceptions import ValidationError
from workbench.lancekit import capability_tables
from workbench.lancekit.answers import IfNoneMatch, answer_bytes, keyed_reads
from workbench.lancekit.predicate import eq
from workbench.lancekit.read_at import AtParam
from workbench.lancekit.read_summary import asked, scan
from workbench.media.deps import DatasetParam, StateDep
from workbench.media.state import dataset_handle


router = APIRouter(prefix="/api/diarization", tags=["diarization"])

# The turns table's column names are the diarization capability's writer-guaranteed contract (the diarize writer always
# produces exactly these, non-null), NOT corpus schema: one definition, which the descriptor suggestion checks a table by.
_TURN_DOC = capability_tables.TURN_DOC
_TURN_ID = capability_tables.TURN_ID
_TURN_SPEAKER = capability_tables.TURN_SPEAKER
_TURN_START = capability_tables.TURN_START
_TURN_END = capability_tables.TURN_END


def _not_built(doc_id: str) -> Response:
    """The empty answer for an undeclared capability, a missing table or a document with no turns."""
    return arrow_answer(with_metadata(pa.table({}), built=False, doc_id=doc_id))


@router.get("/{doc_id}", dependencies=[READS_DATASET])
def get_diarization(
    caller: CallerDep, doc_id: str, state: StateDep, dataset: DatasetParam = None, at: AtParam = None, if_none_match: IfNoneMatch = None
) -> Response:
    """A recording's speaker turns sorted by start, as one Arrow IPC stream of the turns table's own columns
    (``turn_id``, ``speaker``, ``start``, ``end``, with their types), ``built`` and ``doc_id`` in the metadata;
    ``built: false`` and no columns if absent; tagged by the turns table read (`workbench.lancekit.answers`)."""
    handle = dataset_handle(state, dataset, caller, at=at)
    # Whitelist the path param against the descriptor's identity pattern BEFORE
    # it is inlined into the Lance filter literal below — otherwise a crafted
    # doc_id is a SQL-injection vector.
    if re.fullmatch(handle.declared.identity.doc_key_pattern, doc_id) is None:
        raise ValidationError("invalid doc_id")
    target = handle.declared.capabilities.get("diarization")
    if target is None:
        return _not_built(doc_id)
    table = target.partition(".")[0]
    if not handle.has_table(table):
        return _not_built(doc_id)
    # The columns are a writer-guaranteed contract (every row carries all four, non-null), so they are named: a schema
    # drift fails the read loudly rather than answering a built-but-empty payload the timeline can't render.
    asked(f"turns of {doc_id}, by start")
    opened, key = keyed_reads(handle, [table], "diarization", doc_id)

    def build() -> bytes:
        turns = scan(opened[table], columns=[_TURN_ID, _TURN_SPEAKER, _TURN_START, _TURN_END], filter=eq(_TURN_DOC, doc_id))
        if turns.num_rows == 0:
            return arrow_body(with_metadata(pa.table({}), built=False, doc_id=doc_id))
        return arrow_body(with_metadata(turns.sort_by([(_TURN_START, "ascending")]), built=True, doc_id=doc_id))

    return answer_bytes(state.answers, key, if_none_match, build)
