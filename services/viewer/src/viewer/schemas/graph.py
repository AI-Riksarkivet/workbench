"""Response models for the knowledge-graph endpoints (``/api/graph``).

The graph is what a dataset's description declares: its node types and the relationships between them, each read from a
table of the dataset (`workbench.lancekit.descriptor.GraphBinding`). Every endpoint answers ``built: false``
where none is declared or a table of it is absent. The status is the one JSON answer; every other
graph answer is Arrow (`docs/design/data-path.md` §5).
"""

from pydantic import BaseModel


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
