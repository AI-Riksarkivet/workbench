"""A dataset's schema: each table's version, rows, fields, key and indexes, the roles its description gives each, and how
the tables connect (`GET /api/datasets/{id}/schema`, the Schema panel's one read).

Built from the facts the caller's open of the dataset already holds (`workbench.lancekit.introspect.TableInfo`, read
from each table's manifest at its open, or at the versions a read names, `workbench.lancekit.registry.PinnedHandle`), so
it reads no row, fetches nothing a table's open did not, and asks the catalog nothing beyond the dataset's open every door
makes. Every fact is the manifest's: a field's Arrow type and nullability (the schema), the unenforced primary key (its
fields' metadata), each index with its columns (the index section) and the rows it covers and does not (its segments'
fragment bitmaps against the fragments' row and deletion counts), the fragments and the rows deleted.

The roles and connections are those of the description that applies (the deployment's file, the pipeline's stamp, or a
person's record, by `workbench.lancekit.registry.applying`): which table holds the documents and which the items, which column of each
plays what, and which columns of one table name rows of another (a row's document key, a role table's key of an item,
the keys of a graph's nodes, as the capabilities' contracts name them, `workbench.lancekit.capability_tables`). A
dataset with no description it can use answers the suggestion's (`workbench.lancekit.suggestion.suggest`), each marked
suggested, and only where exactly one candidate fits: what a person is asked to pick is no claim. The suggestion is
made here with no sample: its tables and connections follow from names, types and indexes alone (a sample only says
which kind of media a blob holds, or whether a text column holds word alignments), so this read samples nothing.

Not kept in the answer budget, unlike a data answer: it is built in memory from facts the registry already keeps per
table version, so keeping it would spend the budget on an answer that costs nothing to make again.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from datetime import datetime
from enum import StrEnum
from typing import Final

from pydantic import AwareDatetime, BaseModel, Field

from workbench.lancekit import capability_tables as contract
from workbench.lancekit.declaring import differing
from workbench.lancekit.descriptor import DatasetDescriptor, Declared, DeclaredBy, Fault, FrameBinding, GraphBinding
from workbench.lancekit.introspect import ColumnInfo, Compaction, IndexInfo, TableInfo
from workbench.lancekit.read_at import MOST_TABLES
from workbench.lancekit.suggestion import ChoiceState, DescriptorSuggestion, suggest


#: The most tables answered in full: as many as one read may name versions of (`read_at.MOST_TABLES`), so every table
#: the panel draws can be read at its version; the rest are named in ``tables_cut``. A dataset's tables are a handful
#: (the demo's page corpus has eight).
TABLES: Final = MOST_TABLES
#: The most fields answered of one table: the panel's card folds past 12, and a table of thousands of columns answers
#: its role, key and indexed columns first, then the rest in schema order; ``fields_cut`` says how many were left out.
FIELDS: Final = 128
#: The most indexes answered of one table (Lance bounds none), as many as fields; ``indexes_cut`` counts the rest.
INDEXES: Final = FIELDS
#: An Arrow type longer than this (a deep struct's) is cut to it, ending in an ellipsis: a card shows a type, and a
#: struct of a thousand children is no type a person reads.
TYPE_CHARS: Final = 256


class Role(StrEnum):
    """What a table holds, as a description names it."""

    DOCUMENTS = "documents"
    #: The rows a search lists: the dataset's items.
    ITEMS = "items"
    #: A searchable vector column kept in a table of its own, beside the items.
    VECTORS = "vectors"
    ATLAS = "atlas"
    FRAMES = "frames"
    #: Speaker turns (the ``diarization`` capability).
    TURNS = "turns"
    TOPICS = "topics"
    ENTITIES = "entities"
    RELATIONSHIPS = "relationships"
    MENTIONS = "mentions"
    #: The knowledge graph's passages: the parts of the documents its nodes are found in.
    PASSAGES = "passages"
    SCORES = "scores"
    EMBEDDINGS = "embeddings"


class Played(BaseModel):
    """One role a table plays, and what each of its columns named in it does there (``key``, ``media``, ``full_text``,
    ...): each column named is one the table holds."""

    role: Role
    #: The search's or the atlas space's name, for a role a description may declare several of.
    name: str | None = None
    columns: dict[str, list[str]] = Field(default_factory=dict)
    #: The suggestion's, not a description's.
    suggested: bool = False


class Link(StrEnum):
    """Why one table's columns name rows of another."""

    #: A row names its document by the document key.
    DOCUMENT = "document"
    #: A role table's row names an item by the items' key.
    ITEM = "item"
    #: A graph's table names a node by its key.
    GRAPH = "graph"


class Connection(BaseModel):
    """``columns`` of ``table`` name a row of ``references`` by its ``referenced_columns``, in order."""

    table: str
    columns: list[str]
    references: str
    referenced_columns: list[str]
    link: Link
    suggested: bool = False


class SchemaTable(BaseModel):
    """One table at the version read."""

    name: str
    version: int
    committed_at: AwareDatetime
    row_count: int
    fragments: int
    deleted_rows: int
    compaction: Compaction
    fields: list[ColumnInfo]
    #: How many fields past :data:`FIELDS` were left out.
    fields_cut: int = 0
    primary_key: list[str]
    indexes: list[IndexInfo]
    #: How many indexes past :data:`INDEXES` were left out.
    indexes_cut: int = 0
    roles: list[Played] = Field(default_factory=list)


class Overrides(BaseModel):
    """How a person's description stands to the pipeline's stamp it overrides (ADR 0048)."""

    #: The roles the two give differently, by the paths the description form answers them by
    #: (`workbench.lancekit.declaring.differing`).
    differs: list[str]
    #: Whether the pipeline stamped the dataset anew since the description was set: its stamp declares other than the one
    #: the record kept the digest of. A table merely written since is no new stamp.
    changed: bool


class Description(BaseModel):
    """Which description gave the roles and connections, and who set it."""

    #: The deployment's file, the pipeline's stamp, or a person; ``None`` where none applies.
    declared_by: DeclaredBy | None = None
    #: The person who set it, as their principal (``<idp>~<subject>``), and when: a person's record alone names them.
    set_by: str | None = None
    set_at: datetime | None = None
    #: What of the pipeline's stamp a person's description overrides, where one stands.
    overrides: Overrides | None = None
    #: Whether the pipeline stamped a description the tables hold, whichever applies.
    stamped: bool = False
    #: The descriptions people set could not be read just now: one may stand that is not the one applied.
    unchecked: bool = False
    #: Why a description the dataset carries, or one a person set, is not used at all.
    problem: str | None = None
    #: What of the description that applies is not used, by role, each with why
    #: (`workbench.lancekit.descriptor.DatasetDescriptor.left_out`).
    left_out: dict[str, str] = Field(default_factory=dict)
    #: What is wrong with the tables in each, said beside the role that names it.
    faults: dict[str, Fault] = Field(default_factory=dict)
    #: The roles and connections are the suggestion's: no description applies.
    suggested: bool = False


class DatasetSchema(BaseModel):
    """A dataset's tables and how they connect, as the Schema panel reads them."""

    id: str
    source: str
    kind: str
    description: Description
    tables: list[SchemaTable]
    connections: list[Connection]
    #: Tables with neither a role nor a connection, by name.
    unrelated: list[str]
    #: The tables the catalog lists that could not be read, each with why.
    unreadable: dict[str, str]
    #: Tables past :data:`TABLES`, by name, answered with nothing else.
    tables_cut: list[str] = Field(default_factory=list)


class _Layout:
    """The roles and connections found, each kept only where its tables and columns are the dataset's."""

    def __init__(self, tables: dict[str, TableInfo], *, suggested: bool) -> None:
        self.tables = tables
        self.suggested = suggested
        self.roles: dict[str, list[Played]] = {}
        self.connections: list[Connection] = []

    def holds(self, table: str | None, columns: Iterable[str | None]) -> bool:
        info = self.tables.get(table) if table else None
        return info is not None and all(c is not None and info.column(c) is not None for c in columns)

    def play(self, table: str | None, role: Role, columns: Mapping[str, Iterable[str | None]], name: str | None = None) -> None:
        info = self.tables.get(table) if table else None
        if table is None or info is None:
            return
        held = {what: [c for c in named if c is not None and info.column(c) is not None] for what, named in columns.items()}
        played = Played(role=role, name=name, columns={what: named for what, named in held.items() if named}, suggested=self.suggested)
        if played not in self.roles.setdefault(table, []):
            self.roles[table].append(played)

    def link(self, table: str | None, columns: list[str], references: str | None, referenced: list[str], link: Link) -> None:
        if table is None or references is None or table == references or not columns:
            return
        if not (self.holds(table, columns) and self.holds(references, referenced)):
            return
        # One connection a pair, by the first role that says it: a graph may join items to documents by the column that names
        # an item's document already.
        if not any((c.table, c.columns, c.references, c.referenced_columns) == (table, columns, references, referenced) for c in self.connections):
            self.connections.append(
                Connection(table=table, columns=columns, references=references, referenced_columns=referenced, link=link, suggested=self.suggested)
            )

    def keyed(
        self, table: str | None, role: Role, columns: Mapping[str, Iterable[str | None]], key: list[str], items: str | None, name: str | None = None
    ) -> None:
        """A table whose rows each name one item by the items' key, which it holds."""
        self.play(table, role, {**columns, "key": key}, name)
        self.link(table, key, items, key, Link.ITEM)

    def graph(self, graph: GraphBinding, documents: str | None, doc_key: str | None) -> None:
        """A graph's node and relationship tables, each by what it is called in it, and how they name each other."""
        by_label = {node.label: node for node in graph.nodes}
        for node in graph.nodes:
            says = node.passage
            if says is None:
                self.play(node.table, Role.ENTITIES, {"key": [node.key], "name": [node.name], "type": [node.type]}, node.label)
                continue
            columns = {"key": [node.key], "document_key": [says.document], "text": [says.text], "title": [says.title]}
            self.play(node.table, Role.PASSAGES, {**columns, "start": [says.start], "end": [says.end]}, node.label)
            if doc_key is not None:
                self.link(node.table, [says.document], documents, [doc_key], Link.DOCUMENT)
        for relationship in graph.relationships:
            r, source, target = relationship, by_label[relationship.source], by_label[relationship.target]
            located = (source.passage is None) != (target.passage is None)
            ends = {"source": [r.source_key], "target": [r.target_key], "type": [r.kind]}
            self.play(r.table, Role.MENTIONS if located else Role.RELATIONSHIPS, ends, r.type)
            self.link(r.table, [r.source_key], source.table, [source.key], Link.GRAPH)
            self.link(r.table, [r.target_key], target.table, [target.key], Link.GRAPH)

    def turns(self, table: str, documents: str | None, doc_key: str | None) -> None:
        self.play(
            table,
            Role.TURNS,
            {"document_key": [contract.TURN_DOC], "speaker": [contract.TURN_SPEAKER], "start": [contract.TURN_START], "end": [contract.TURN_END]},
        )
        if doc_key is not None:
            self.link(table, [contract.TURN_DOC], documents, [doc_key], Link.DOCUMENT)


def _split(target: str) -> tuple[str, str | None]:
    """A capability's ``<table>.<column>`` (or ``<table>``)."""
    table, _, column = target.partition(".")
    return table, column or None


def _frame_parts(picture: str | None, thumbnail: str | None, thumbnail_mime: str | None) -> dict[str, list[str | None]]:
    """What each column of a frames table is there."""
    return {"frame": [picture], "frame_index": [contract.FRAME_INDEX], "thumbnail": [thumbnail], "thumbnail_mime": [thumbnail_mime]}


def _declared(declared: Declared, layout: _Layout) -> None:
    """The roles and connections ``declared`` gives."""
    identity, display, document = declared.identity, declared.display, declared.document
    key, doc_key = identity.key_fields, identity.doc_key
    documents = document.table if document is not None else None
    titles, details = display.title, [m.field for m in display.metadata]
    if document is not None:
        time_base = document.time_base
        layout.play(
            documents,
            Role.DOCUMENTS,
            {
                "key": [doc_key],
                "media": [document.media_blob],
                "mime": [document.mime],
                "thumbnail": [document.thumbnail],
                "thumbnail_mime": [document.thumbnail_mime],
                "time_base": [time_base.num, time_base.den] if time_base else [],
                "title": titles,
                "detail": details,
            },
        )
    capabilities = declared.capabilities
    alignments = _split(capabilities["alignments"]) if "alignments" in capabilities else None
    for search in declared.searches:
        rows = search.row_table
        layout.play(
            rows,
            Role.ITEMS,
            {
                "key": key,
                "document_key": [doc_key] if document is not None else [],
                "full_text": [search.fts.column] if search.fts and search.fts.table == rows else [],
                "vector": [v.column for v in search.vectors.values() if v.table == rows],
                "filter": search.filterable,
                "title": titles,
                "body": [display.body],
                "caption": [display.caption],
                "detail": details,
                "time": [declared.time.start, declared.time.end] if declared.time else [],
                "alignments": [alignments[1]] if alignments and alignments[0] == rows else [],
            },
            name=search.name,
        )
        layout.link(rows, [doc_key], documents, [doc_key], Link.DOCUMENT)
        for vector in search.vectors.values():
            if vector.table != rows:
                layout.keyed(vector.table, Role.VECTORS, {"vector": [vector.column]}, key, rows, name=search.name)
    items = declared.search.row_table if declared.search else None
    for space in declared.atlas:
        colours = [c.column for c in space.channels if c.name not in space.topics]
        topics = [c.column for c in space.topic_channels()]
        columns = {"x": [space.x], "y": [space.y], "cluster": [space.cluster], "topic": topics, "channel": colours}
        layout.keyed(space.table, Role.ATLAS, columns, key, items, name=space.name)
    if declared.frames_at is not None:
        table, column = declared.frames_at
        small = declared.frames or FrameBinding()
        layout.keyed(table, Role.FRAMES, _frame_parts(column, small.thumbnail, small.thumbnail_mime), key, items)
    if "diarization" in capabilities:
        layout.turns(_split(capabilities["diarization"])[0], documents, doc_key if document is not None else None)
    if "topics" in capabilities:
        table, column = _split(capabilities["topics"])
        layout.play(table, Role.TOPICS, {"hierarchy": [column], "layers": [contract.TOPIC_LAYERS], "count": [contract.TOPIC_CHUNKS]})
    if declared.graph is not None:
        layout.graph(declared.graph, documents, doc_key if document is not None else None)
    sampling = declared.sampling
    if sampling is not None and sampling.scores is not None:
        layout.keyed(sampling.scores.table, Role.SCORES, {"score": [sampling.scores.column]}, key, items)
    if sampling is not None and sampling.embeddings is not None:
        layout.keyed(sampling.embeddings.table, Role.EMBEDDINGS, {"vector": [sampling.embeddings.column]}, key, items)


def _one[T](state: ChoiceState, value: T | None) -> T | None:
    """A choice's value where the suggestion fills it in (one candidate fits) or a table states it."""
    return value if state in (ChoiceState.SUGGESTED, ChoiceState.STATED) else None


def _suggested(suggestion: DescriptorSuggestion, layout: _Layout) -> None:
    """The roles and connections the suggestion fills in: only where exactly one candidate fits, or Lance states it."""
    document = _one(suggestion.document.state, suggestion.document.value)
    search = _one(suggestion.search.state, suggestion.search.value)
    doc_key = _one(search.doc_key.state, search.doc_key.value) if search else None
    key = (_one(search.key_fields.state, search.key_fields.value) or []) if search else []
    documents = document.table if document else None
    if document is not None:
        time_base = _one(document.time_base.state, document.time_base.value)
        layout.play(
            documents,
            Role.DOCUMENTS,
            {
                "key": [doc_key],
                "media": [document.media_blob],
                "mime": [_one(document.mime.state, document.mime.value)],
                "thumbnail": [_one(document.thumbnail.state, document.thumbnail.value)],
                "thumbnail_mime": [_one(document.thumbnail_mime.state, document.thumbnail_mime.value)],
                "time_base": [time_base.num, time_base.den] if time_base else [],
            },
        )
    items = search.row_table if search else None
    if search is not None:
        fts = _one(search.fts.state, search.fts.value)
        layout.play(items, Role.ITEMS, {"key": key, "document_key": [doc_key] if document else [], "full_text": [fts.column] if fts else []})
        if doc_key is not None:
            layout.link(items, [doc_key], documents, [doc_key], Link.DOCUMENT)
        # The x and the y are filled in together or neither is.
        if (x := _one(search.atlas_x.state, search.atlas_x.value)) is not None:
            y, cluster = _one(search.atlas_y.state, search.atlas_y.value), _one(search.atlas_cluster.state, search.atlas_cluster.value)
            layout.keyed(items, Role.ATLAS, {"x": [x], "y": [y], "cluster": [cluster]}, key, items)
    for space in suggestion.atlas:
        layout.keyed(space.table, Role.ATLAS, {"x": [space.x], "y": [space.y], "cluster": [space.cluster]}, key, items, name=space.name)
    if (frames := _one(suggestion.frames.state, suggestion.frames.value)) is not None:
        thumbnail, mime = _one(frames.thumbnail.state, frames.thumbnail.value), _one(frames.thumbnail_mime.state, frames.thumbnail_mime.value)
        layout.keyed(frames.table, Role.FRAMES, _frame_parts(frames.picture, thumbnail, mime), key, items)
    if (turns := _one(suggestion.diarization.state, suggestion.diarization.value)) is not None:
        layout.turns(turns, documents, doc_key)
    if (topics := _one(suggestion.topics.state, suggestion.topics.value)) is not None:
        table, column = _split(topics)
        layout.play(table, Role.TOPICS, {"hierarchy": [column], "layers": [contract.TOPIC_LAYERS], "count": [contract.TOPIC_CHUNKS]})
    if (graph := _one(suggestion.graph.state, suggestion.graph.value)) is not None:
        layout.graph(graph, documents, doc_key)
    if (embeddings := _one(suggestion.embeddings.state, suggestion.embeddings.value)) is not None:
        table, column = _split(embeddings)
        layout.keyed(table, Role.EMBEDDINGS, {"vector": [column]}, key, items)


def _type(column: ColumnInfo) -> ColumnInfo:
    if len(column.arrow_type) <= TYPE_CHARS:
        return column
    return column.model_copy(update={"arrow_type": column.arrow_type[: TYPE_CHARS - 1] + "…"})


def _table(info: TableInfo, roles: list[Played]) -> SchemaTable:
    """``info`` as answered: its fields within :data:`FIELDS`, those a role, the key or an index names kept first and
    answered in schema order, and its indexes within :data:`INDEXES`."""
    named = {c for played in roles for columns in played.columns.values() for c in columns}
    named |= set(info.primary_key) | {c for ix in info.indexes for c in ix.columns}
    first = [c.name for c in info.columns if c.name in named]
    kept = set((first + [c.name for c in info.columns if c.name not in named])[:FIELDS])
    return SchemaTable(
        name=info.name,
        version=info.version,
        committed_at=info.committed_at,
        row_count=info.row_count,
        fragments=info.fragments,
        deleted_rows=info.deleted_rows,
        compaction=info.compaction,
        fields=[_type(c) for c in info.columns if c.name in kept],
        fields_cut=len(info.columns) - len(kept),
        primary_key=info.primary_key,
        indexes=info.indexes[:INDEXES],
        indexes_cut=max(0, len(info.indexes) - INDEXES),
        roles=roles,
    )


def _laid_out(descriptor: DatasetDescriptor) -> _Layout:
    """The roles and connections of ``descriptor``'s description, or of the suggestion made from its tables where none
    applies."""
    layout = _Layout(descriptor.tables, suggested=descriptor.declared is None)
    if descriptor.declared is not None:
        _declared(descriptor.declared, layout)
    else:
        _suggested(suggest(descriptor.id, descriptor.tables, {}), layout)
    return layout


#: The roles whose key names one row of their table and no other: a table that names an item by the items' key (its
#: vectors, its frames) may hold several rows of one.
_KEYED: Final = frozenset({Role.DOCUMENTS, Role.ITEMS, Role.ENTITIES, Role.PASSAGES})


def keys_and_references(descriptor: DatasetDescriptor) -> tuple[list[tuple[str, list[str]]], list[Connection]]:
    """What ``descriptor``'s tables should hold for its description to be true: each table's key, a table and the columns
    that name one row of it (the key Lance states among them), and each reference, as the Schema panel draws them."""
    layout = _laid_out(descriptor)
    keys = [(table, played.columns["key"]) for table, roles in layout.roles.items() for played in roles if played.role in _KEYED and "key" in played.columns]
    keys += [(name, info.primary_key) for name, info in descriptor.tables.items() if info.primary_key]
    return [(table, list(columns)) for table, columns in dict.fromkeys((table, tuple(columns)) for table, columns in keys)], layout.connections


def _overrides(descriptor: DatasetDescriptor) -> Overrides | None:
    if descriptor.declared_by is not DeclaredBy.PERSON or descriptor.declared is None or descriptor.stamp is None:
        return None
    return Overrides(differs=differing(descriptor.declared, descriptor.stamp), changed=descriptor.person_stamp != descriptor.stamp_digest)


def dataset_schema(descriptor: DatasetDescriptor) -> DatasetSchema:
    """``descriptor``'s tables and how they connect: the roles and connections of its description, or of the suggestion
    made from its tables where none applies; every table it holds, at most :data:`TABLES` in full, those with a role or a
    connection first, the rest by name."""
    tables = descriptor.tables
    layout = _laid_out(descriptor)
    connected = {c.table for c in layout.connections} | {c.references for c in layout.connections}
    related = connected | layout.roles.keys()
    ordered = sorted(tables, key=lambda name: (name not in related, name))
    return DatasetSchema(
        id=descriptor.id,
        source=descriptor.source,
        kind=descriptor.kind,
        description=Description(
            declared_by=descriptor.declared_by,
            set_by=descriptor.person_set_by,
            set_at=descriptor.person_set_at,
            overrides=_overrides(descriptor),
            stamped=descriptor.stamp is not None,
            unchecked=descriptor.person_unchecked,
            problem=descriptor.problem or descriptor.person_problem,
            left_out=descriptor.left_out,
            faults=descriptor.faults,
            suggested=descriptor.declared is None,
        ),
        tables=[_table(tables[name], layout.roles.get(name, [])) for name in ordered[:TABLES]],
        connections=layout.connections,
        unrelated=sorted(name for name in tables if name not in related),
        unreadable=descriptor.unreadable,
        tables_cut=ordered[TABLES:],
    )
