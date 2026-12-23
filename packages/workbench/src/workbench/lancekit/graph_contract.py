"""The published stamp's knowledge graph, read into a graph binding: the one place its tables' names are known.

A pipeline outside this repository writes a knowledge graph as four tables of one prefix (``kg_entities``, ``kg_chunks``,
``kg_mentions``, ``kg_relationships``) and stamps its dataset ``capabilities.graph = "<prefix>entities"``, with the column
its passages are titled by in ``graph_presets.clip_title_column``. A stamp is written on tables the workbench may never
rewrite, so that form is read for as long as it is published. It is read once, where a dataset's description is loaded
(`workbench.lancekit.registry`), into the binding a description may also state outright (`GraphBinding`), and everything
past that point reads the binding alone. A stamp that states both means the binding.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import TYPE_CHECKING, Any, Final

from workbench.lancekit.capability_tables import ValueKind
from workbench.lancekit.descriptor import Declared, GraphBinding, GraphNodes, GraphPassage, GraphRelationships
from workbench.lancekit.introspect import TableInfo


if TYPE_CHECKING:
    from workbench.lancekit.suggestion import Answers


ENTITIES: Final = "entities"
CHUNKS: Final = "chunks"
MENTIONS: Final = "mentions"
RELATIONSHIPS: Final = "relationships"

#: The capability that names the entities table, and the extra field that names a passage's title.
_CAPABILITY: Final = "graph"
_PRESETS: Final = "graph_presets"
_CLIP_TITLE: Final = "clip_title_column"
#: The path a person's answers named the passages' title by, beside the entities table.
_CLIP_TITLE_ANSWER: Final = "graph.clip_title"

#: The columns each of the four tables is written with, and what each holds.
SHAPES: Final[dict[str, dict[str, ValueKind]]] = {
    ENTITIES: {"entity_id": "text", "name": "text", "entity_type": "text", "mention_count": "integer"},
    CHUNKS: {"chunk_id": "text", "doc_id": "key", "start_s": "number", "end_s": "number", "text": "text"},
    MENTIONS: {"source_entity_id": "text", "target_chunk_id": "text"},
    RELATIONSHIPS: {"source_entity_id": "text", "target_entity_id": "text", "description": "text"},
}


def contract_graph(entities: str, tables: Mapping[str, TableInfo], clip_title: str | None = None) -> GraphBinding | None:
    """The graph the contract names by its ``entities`` table, or ``None`` for a table not named as one. Its keys and
    endpoints are stated whatever the tables hold, so one they lack is refused by name; what a writer may leave out (a
    relationship's kind, the passages' title) is stated only where its table holds it."""
    prefix = entities.removesuffix(ENTITIES)
    if prefix == entities:
        return None
    chunks, relationships = f"{prefix}{CHUNKS}", f"{prefix}{RELATIONSHIPS}"

    def held(table: str, column: str | None) -> str | None:
        info = tables.get(table)
        return column if column is not None and info is not None and info.column(column) is not None else None

    return GraphBinding(
        nodes=[
            GraphNodes(label="Entity", table=entities, key="entity_id", name="name", type="entity_type", rank=held(entities, "mention_count")),
            GraphNodes(
                label="Chunk",
                table=chunks,
                key="chunk_id",
                passage=GraphPassage(document="doc_id", text="text", start=held(chunks, "start_s"), end=held(chunks, "end_s"), title=held(chunks, clip_title)),
            ),
        ],
        relationships=[
            GraphRelationships(
                type="RELATIONSHIP",
                table=relationships,
                source="Entity",
                target="Entity",
                source_key="source_entity_id",
                target_key="target_entity_id",
                kind=held(relationships, "relationship_type"),
                description=held(relationships, "description"),
            ),
            GraphRelationships(
                type="MENTIONS",
                table=f"{prefix}{MENTIONS}",
                source="Entity",
                target="Chunk",
                source_key="source_entity_id",
                target_key="target_chunk_id",
            ),
        ],
    )


def read_in(declared: Declared, tables: Mapping[str, TableInfo]) -> Declared:
    """``declared`` with a graph named by the published contract stated as its binding, and no longer as the contract
    names it; as it is where it names none that way."""
    extra: dict[str, Any] = declared.model_extra or {}
    entities, presets = declared.capabilities.get(_CAPABILITY), extra.get(_PRESETS)
    if entities is None and presets is None:
        return declared
    title = presets.get(_CLIP_TITLE) if isinstance(presets, dict) else None
    graph = declared.graph
    if graph is None and entities is not None:
        graph = contract_graph(entities.partition(".")[0], tables, title if isinstance(title, str) else None)
    capabilities = {name: target for name, target in declared.capabilities.items() if name != _CAPABILITY}
    # `search` is the dump's own copy of the first of `searches`.
    kept = declared.model_dump(exclude={_PRESETS, "search", "graph", "capabilities"})
    return Declared.model_validate({**kept, "capabilities": capabilities, "graph": graph})


def answers_in(answers: Answers | None, declared: Declared) -> Answers | None:
    """A person's ``answers`` with their graph as ``declared``, the description their record applies as to one reader,
    states it: what the form shows, and sends again. One they picked by the contract's name is answered by its binding, and
    one that reader is not shown (`workbench.lancekit.registry.shown_to`) is not answered."""
    graph = answers.get(_CAPABILITY) if answers is not None else None
    if answers is None or graph is None or not (isinstance(graph, str) or declared.graph is None):
        return answers
    kept = {path: answer for path, answer in answers.items() if path not in (_CAPABILITY, _CLIP_TITLE_ANSWER)}
    return kept if declared.graph is None else {**kept, _CAPABILITY: declared.graph}


__all__ = ["CHUNKS", "ENTITIES", "SHAPES", "answers_in", "contract_graph", "read_in"]
