"""Topics endpoint — serve the precomputed topic hierarchy for the Tree page.

The topics table (and its JSONB hierarchy column) come from the descriptor's ``topics`` capability
(``table.column``), the dataset from the optional ``dataset`` query param.
The table is one tiny row, read on demand per request so a topics rebuild is
picked up without restarting the server; an undeclared capability or absent
table returns ``built: false``. One the description names and its tables do not hold is a 404 with why.

A topic chosen in it is a filter on ``topic``, which any topic layer's column meets
(`workbench.lancekit.row_filters.asked_of`); this route is only the hierarchy.

No ``from __future__ import annotations`` here: FastAPI introspects these
signatures at runtime, so the annotations stay real objects.
"""

import json
from typing import Any

from fastapi import APIRouter

from viewer.api.security import READS_DATASET, CallerDep
from viewer.schemas.topics import TopicsResponse
from workbench.exceptions import UnprocessableError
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


def _tree(row: dict[str, Any], table: str, column: str) -> TopicsResponse:
    """The answer the topic tree of ``row``, the one row of its table, is.

    Raises:
        UnprocessableError: The row holds no tree: a cell of it is null, or ``column`` is not JSON, or JSON of something else.
    """
    held = {name: row[name] for name in (_LAYERS, _N_CHUNKS, column)}
    if missing := [name for name, value in held.items() if value is None]:
        raise UnprocessableError(f"the topic tree cannot be drawn: the table {table} holds nothing in its column {missing[0]}")
    hierarchy = held[column]
    try:
        # Lance answers a JSON column as its text, and one of parts as its value.
        hierarchy = json.loads(hierarchy) if isinstance(hierarchy, str) else hierarchy
    except ValueError as exc:
        raise UnprocessableError(f"the topic tree cannot be drawn: the text in the column {column} of the table {table} is not JSON") from exc
    if not isinstance(hierarchy, dict):
        raise UnprocessableError(f"the topic tree cannot be drawn: the JSON in the column {column} of the table {table} is no tree of named parts")
    return TopicsResponse(built=True, layers=int(row[_LAYERS]), n_chunks=int(row[_N_CHUNKS]), hierarchy=hierarchy, noise_label=NOISE_LABEL)


@router.get("", dependencies=[READS_DATASET])
def get_topics(caller: CallerDep, state: StateDep, dataset: DatasetParam = None, at: AtParam = None) -> TopicsResponse:
    """The topic hierarchy for the treemap, or ``built: false`` if not generated yet."""
    handle = dataset_handle(state, dataset, caller, at=at)
    target = handle.capability("topics")
    if target is None:
        return _NOT_BUILT
    table, _, column = target.partition(".")
    asked("the whole topic tree")
    if handle.missing([table]):
        return _NOT_BUILT
    column = column or _DEFAULT_HIERARCHY_COLUMN
    rows = scan(handle.dataset(table), columns=[_LAYERS, _N_CHUNKS, column], limit=1, batch_size=1).to_pylist()
    return _tree(rows[0], table, column) if rows else _NOT_BUILT
