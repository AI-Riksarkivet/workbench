"""Topics endpoint — serve the precomputed topic hierarchy for the Tree page.

The topics table (and its JSONB hierarchy column) come from the descriptor's ``topics`` capability
(``table.column``), the dataset from the optional ``dataset`` query param.
The table is one tiny row, read on demand per request so a topics rebuild is
picked up without restarting the server; an undeclared capability or absent
table returns ``built: false``.

The topic *filter* lives on the search group (``topic=`` matches any topic
layer column); this route is only the hierarchy.

No ``from __future__ import annotations`` here: FastAPI introspects these
signatures at runtime, so the annotations stay real objects.
"""

import json
from typing import Any

from fastapi import APIRouter

from viewer.api.security import READS_DATASET, CallerDep
from viewer.schemas.topics import TopicsResponse
from workbench.lancekit import capability_tables
from workbench.lancekit.read_at import AtParam
from workbench.lancekit.read_summary import asked, scan
from workbench.media.deps import DatasetParam, StateDep
from workbench.media.read_route import ReadRoute
from workbench.media.state import dataset_handle


router = APIRouter(prefix="/api/topics", tags=["topics"], route_class=ReadRoute)

# Single-row writer contract of the topics capability: build_topic_tree always writes exactly one row with these two
# columns non-null (the hierarchy column name itself comes from the capability declaration).
_LAYERS = capability_tables.TOPIC_LAYERS
_N_CHUNKS = capability_tables.TOPIC_CHUNKS
_DEFAULT_HIERARCHY_COLUMN = capability_tables.TOPIC_HIERARCHY

#: The bucket a noise row (stored as NULL) is shown in, so every path reaches full depth and only true leaves carry a
#: value (d3 sums leaf values up, and a branch that also held one would be counted twice). Served on every answer, so
#: the app never states it itself.
NOISE_LABEL = "(övrigt)"

_NOT_BUILT = TopicsResponse(built=False, noise_label=NOISE_LABEL)


def _decode_jsonb(raw: Any) -> Any:
    """Lance JSONB hands back either the raw JSON string or an already-decoded value."""
    return json.loads(raw) if isinstance(raw, str) else raw


@router.get("", dependencies=[READS_DATASET])
def get_topics(caller: CallerDep, state: StateDep, dataset: DatasetParam = None, at: AtParam = None) -> TopicsResponse:
    """The topic hierarchy for the treemap, or ``built: false`` if not generated yet."""
    handle = dataset_handle(state, dataset, caller, at=at)
    target = handle.declared.capabilities.get("topics")
    if target is None:
        return _NOT_BUILT
    table, _, column = target.partition(".")
    asked("the whole topic tree")
    if handle.missing([table]):
        return _NOT_BUILT
    ds, column = handle.dataset(table), column or _DEFAULT_HIERARCHY_COLUMN
    capability_tables.require_columns(table, int(ds.version), ds.schema.names, (_LAYERS, _N_CHUNKS, column))
    rows = scan(ds, columns=[_LAYERS, _N_CHUNKS, column], limit=1, batch_size=1).to_pylist()
    if not rows:
        return _NOT_BUILT
    # Each is non-null by the writer's contract (build_topic_tree), so a null fails the read rather than answering a
    # payload the treemap cannot draw.
    row = rows[0]
    return TopicsResponse(
        built=True,
        layers=int(row[_LAYERS]),
        n_chunks=int(row[_N_CHUNKS]),
        hierarchy=_decode_jsonb(row[column]),
        noise_label=NOISE_LABEL,
    )
