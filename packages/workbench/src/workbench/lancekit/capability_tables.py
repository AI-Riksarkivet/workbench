"""The tables and columns a descriptor's capabilities are read from: the one definition the viewer's doors read them by
and the descriptor suggestion checks a table's shape against (`workbench.lancekit.suggestion`).

Each shape is a column's name and the kind of value the door reads from it: ``text``, ``integer``, ``number`` (an integer
or a float, which the door reads as a float), or ``key`` (text or an integer, as a document key is either).
"""

from __future__ import annotations

from collections.abc import Iterable
from typing import Final, Literal

from workbench.exceptions import ValidationError


type ValueKind = Literal["text", "integer", "number", "key"]

#: The ``diarization`` capability names a table of speaker turns, a row per turn of one document.
TURN_DOC: Final = "doc_id"
TURN_ID: Final = "turn_id"
TURN_SPEAKER: Final = "speaker_label"
TURN_START: Final = "start"
TURN_END: Final = "end"
TURN_COLUMNS: Final[dict[str, ValueKind]] = {TURN_DOC: "key", TURN_ID: "integer", TURN_SPEAKER: "text", TURN_START: "number", TURN_END: "number"}

#: The ``topics`` capability names a topic tree's table and its hierarchy column (``<table>.<column>``): one row, with
#: how many layers the tree has and how many chunks it counts.
TOPIC_LAYERS: Final = "layers"
TOPIC_CHUNKS: Final = "n_chunks"
TOPIC_HIERARCHY: Final = "hierarchy"
TOPIC_COLUMNS: Final[dict[str, ValueKind]] = {TOPIC_LAYERS: "integer", TOPIC_CHUNKS: "integer"}

#: The ``graph`` capability names a knowledge graph's entities table, ``<prefix>entities``; its chunks, mentions and
#: relationships are the tables of the same prefix.
GRAPH_ENTITIES_SUFFIX: Final = "entities"
GRAPH_CHUNKS_SUFFIX: Final = "chunks"
GRAPH_MENTIONS_SUFFIX: Final = "mentions"
GRAPH_RELATIONSHIPS_SUFFIX: Final = "relationships"
ENTITY_ID: Final = "entity_id"
ENTITY_NAME: Final = "name"
ENTITY_TYPE: Final = "entity_type"
ENTITY_MENTIONS: Final = "mention_count"
CHUNK_ID: Final = "chunk_id"
CHUNK_DOC: Final = "doc_id"
CHUNK_START: Final = "start_s"
CHUNK_END: Final = "end_s"
CHUNK_TEXT: Final = "text"
MENTION_SOURCE: Final = "source_entity_id"
MENTION_TARGET: Final = "target_chunk_id"
RELATIONSHIP_SOURCE: Final = "source_entity_id"
RELATIONSHIP_TARGET: Final = "target_entity_id"
RELATIONSHIP_DESCRIPTION: Final = "description"
#: A relationship's kind (``WORKS_AT``), read where the relationships table holds it; no writer must.
RELATIONSHIP_TYPE: Final = "relationship_type"
GRAPH_TABLES: Final[dict[str, dict[str, ValueKind]]] = {
    GRAPH_ENTITIES_SUFFIX: {ENTITY_ID: "text", ENTITY_NAME: "text", ENTITY_TYPE: "text", ENTITY_MENTIONS: "integer"},
    GRAPH_CHUNKS_SUFFIX: {CHUNK_ID: "text", CHUNK_DOC: "key", CHUNK_START: "number", CHUNK_END: "number", CHUNK_TEXT: "text"},
    GRAPH_MENTIONS_SUFFIX: {MENTION_SOURCE: "text", MENTION_TARGET: "text"},
    GRAPH_RELATIONSHIPS_SUFFIX: {RELATIONSHIP_SOURCE: "text", RELATIONSHIP_TARGET: "text", RELATIONSHIP_DESCRIPTION: "text"},
}

#: The one search filter that names no column: a topic's name, matched against every topic layer of the row table
#: (``topic_l0`` … ``topic_lN``, broadest first).
TOPIC_FILTER: Final = "topic"
TOPIC_LAYER_PREFIX: Final = "topic_l"


def require_columns(table: str, version: int, holds: Iterable[str], needs: Iterable[str]) -> None:
    """Refuse a capability's read of ``table`` at ``version`` where the columns it ``holds`` lack one the read ``needs``:
    a version from before the column was added, since a description is of the tables as they are now.

    Raises:
        ValidationError: Naming the table, the version and each column it lacks.
    """
    held = set(holds)
    if lacks := [name for name in needs if name not in held]:
        named = " and ".join(repr(name) for name in lacks)
        raise ValidationError(f"version {version} of {table}, which this reads, has no column {named}, which the dataset's description names")


def topic_layer_columns(names: list[str] | tuple[str, ...]) -> list[str]:
    """The topic layer columns among ``names`` (``topic_l<N>``), broadest layer first; a column that merely shares the
    prefix is not one."""
    return sorted(
        (c for c in names if c.startswith(TOPIC_LAYER_PREFIX) and c.removeprefix(TOPIC_LAYER_PREFIX).isdigit()),
        key=lambda c: int(c.removeprefix(TOPIC_LAYER_PREFIX)),
    )
