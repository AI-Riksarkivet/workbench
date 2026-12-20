"""Response models for the knowledge-graph endpoints (``/api/graph``).

The graph is four Lance tables produced offline by the LightRAG build +
adapter: ``kg_entities`` (deduped entities), ``kg_chunks`` (the 30 s transcript
clips entities were extracted from), ``kg_mentions`` (entity→chunk), and
``kg_relationships`` (entity→entity edges LightRAG pulled from the text). Every
endpoint answers ``built: false`` when ``kg_entities.lance`` is absent. The status is the one JSON answer; every other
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
    #: What the bounded read of the four tables left out (which tables, how many of their rows, and why), or ``None``
    #: when the graph was built from every row.
    cut: str | None = None
