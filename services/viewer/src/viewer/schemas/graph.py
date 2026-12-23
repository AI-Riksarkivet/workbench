"""What the doors of a dataset's graph answer (``/api/graph``, and a query's drawing).

The graph is what a dataset's description declares: its node types and the relationships between them, each read from a
table of the dataset (`workbench.lancekit.descriptor.GraphBinding`). Every endpoint answers ``built: false``
where none is declared or a table of it is absent. The status is the one JSON answer; every other
graph answer is Arrow (`docs/design/data-path.md` §5).
"""

from typing import Final

import pyarrow as pa
from fastapi import Response
from pydantic import BaseModel

from workbench.arrow_answers import arrow_answer, part, with_metadata


#: The most nodes and passages a request names, as drawn or selected; and so the most passages an answer's drawing names, for
#: one request to list.
MOST_SHOWN: Final = 5_000


class GraphStatusResponse(BaseModel):
    """Row counts of the graph as built, for the explorer's empty-state / header, or ``built: false``."""

    built: bool
    entities: int = 0
    relations: int = 0
    mentions: int = 0
    videos: int = 0
    #: What the bounded read of its tables left out (which tables, how many of their rows, and why), or ``None``
    #: when the graph was built from every row.
    cut: str | None = None


def not_built(*parts: str) -> Response:
    """The answer of a dataset whose graph is not built: each part empty, ``built: false`` on the first."""
    tables = [part(pa.table({}), name) for name in parts] if parts else [pa.table({})]
    tables[0] = with_metadata(tables[0], built=False)
    return arrow_answer(*tables)


def drawn_nodes(nodes: pa.Table) -> pa.Table:
    """Nodes (`viewer.services.dataset_graph.GraphStructure.nodes`) as every graph answer names them."""
    return nodes.rename_columns(["id", "name", "type", "mentions", "videos"])
