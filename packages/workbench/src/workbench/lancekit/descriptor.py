"""The dataset descriptor — declared semantic roles + discovered facts, merged.

The *declared* half (LANCE_MEDIA_MERGE §4.2) carries what introspection cannot
know: which fields form row identity, which table/column serve the media
bytes, what to display, how search modes bind to vector columns. It is DATA —
read from a config file in ``config/descriptors/<dataset>.json`` (override,
for datasets we can't rewrite) or from the ``lance_media.descriptor`` schema-
metadata key stamped at table-create time.

:func:`validate_descriptor` enforces the load-bearing invariants against the
live schema at load time (and in tests): identity fields must exist, the media
blob column must really be blob-v2, every vector binding must name an actual
FixedSizeList column with the declared dimension, and every other role must name
a column of a type its views can read (:func:`_role_problems`).
"""

from __future__ import annotations

import hashlib
import json
import logging
from collections import Counter
from collections.abc import Collection, Container, Iterable
from datetime import datetime
from enum import StrEnum
from typing import Annotated, Any, Final, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, computed_field, field_validator, model_validator

from workbench.lancekit import capability_tables
from workbench.lancekit import column_kinds as kinds
from workbench.lancekit.column_kinds import Kind
from workbench.lancekit.introspect import ColumnInfo, TableInfo


logger = logging.getLogger(__name__)

DESCRIPTOR_METADATA_KEY = b"lance_media.descriptor"


class DeclaredBy(StrEnum):
    """Who declared a dataset's roles, in the order one is preferred to the next."""

    #: The deployment's descriptor file (`WORKBENCH_DESCRIPTOR_DIR`): git's word.
    FILE = "file"
    #: A person who may write every table it names, kept by the workbench (`workbench.descriptors`); over a stamp, their
    #: record overrides it and the stamp stays on its tables (ADR 0048).
    PERSON = "person"
    #: The ``lance_media.descriptor`` stamp its writer left on a table.
    STAMP = "stamp"


#: Which element a player hands a document's media to.
type MediaKind = Literal["image", "audio", "video"]


class Identity(BaseModel):
    """Row identity: the key fields, which of a row's columns names its document, and the pattern a document's key is of."""

    #: Each column once, though its writer name one twice.
    key_fields: Annotated[list[str], Field(min_length=1)]
    #: The first of the key where none is named, so a row found by one column alone is a document of its own.
    doc_key: str = ""
    #: Any text of one line where its writer states none: a key is what its column holds, spaces and slashes too.
    doc_key_pattern: str = r"^[^\x00-\x1f\x7f]{1,1024}$"

    @model_validator(mode="after")
    def _named_by_its_key(self) -> Self:
        self.key_fields = list(dict.fromkeys(self.key_fields))
        self.doc_key = self.doc_key or self.key_fields[0]
        return self

    @property
    def item_fields(self) -> list[str]:
        """The columns an item is named by wherever one is, a link, a task, a frame or a door's ``key``: its document's
        first, then the rest of its key as declared. The key alone tells one row from another."""
        return [self.doc_key, *(field for field in self.key_fields if field != self.doc_key)]


class TimeBaseColumns(BaseModel):
    """The two int32 columns of a document's row that hold its time base: one frame of a film or one sample of a
    recording lasts ``num / den`` seconds (`workbench.media_time.TimeBase`), written by the pipeline that made the
    dataset, which read it from the media. A film at 25 frames a second holds 1/25, an NTSC film 1001/30000, a 48 kHz
    recording 1/48000. A rational in two integers, never a float rate: no binary float holds 30000/1001."""

    model_config = ConfigDict(extra="forbid")

    num: str
    den: str


class DocumentBinding(BaseModel):
    """Where a document's media bytes and thumbnail live, what kind of media they are, and how long one of their frames
    or samples lasts.

    ``media_blob``, ``mime``, ``thumbnail`` and ``thumbnail_mime`` each name a COLUMN of ``table``: the mime columns hold
    each row's media type. ``kind`` is the one fact about the media no column states, which element a player hands it
    to; undeclared, a corpus with a time binding is read as video and any other as images. ``time_base`` names the two
    columns a recording's or a film's time base is in: a label on a moment of one is a frame or sample number, and a
    dataset that declares no time base has items no label can be timed on.
    """

    table: str
    media_blob: str
    kind: MediaKind | None = None
    mime: str | None = None
    thumbnail: str | None = None
    thumbnail_mime: str | None = None
    time_base: TimeBaseColumns | None = None


class FrameBinding(BaseModel):
    """What the table of the ``frames`` capability holds of each frame beside its picture.

    ``thumbnail`` and ``thumbnail_mime`` each name a COLUMN of that table, as a document's do (:class:`DocumentBinding`): the
    same picture small enough to decode for a tile, and its media type. A row that holds none is shown by its frame.
    """

    model_config = ConfigDict(extra="forbid")

    thumbnail: str | None = None
    thumbnail_mime: str | None = None


class TimeBinding(BaseModel):
    start: str
    end: str


class MetadataField(BaseModel):
    field: str
    label: str


class Display(BaseModel):
    title: list[str] = Field(default_factory=list)
    body: str | None = None
    caption: str | None = None
    metadata: list[MetadataField] = Field(default_factory=list)

    @field_validator("metadata")
    @classmethod
    def _each_once(cls, metadata: list[MetadataField]) -> list[MetadataField]:
        """A column named twice is one detail, called what it is called first: a list of an item's details holds each by
        its column."""
        first: dict[str, MetadataField] = {}
        for detail in metadata:
            first.setdefault(detail.field, detail)
        return list(first.values())


class VectorBinding(BaseModel):
    """One searchable vector column and how a query reaches its space."""

    table: str
    column: str
    dim: int
    query_encoder: str  # "text" | "image" — which encoder embeds the query
    caption_source: str | None = None  # FTS-able text column in the same space, if any
    #: The model that made the column's vectors, as its writer names it. Vectors of two models are never compared, so
    #: what is measured on them records it.
    model: str | None = None


class ScoreBinding(BaseModel):
    """A column a pipeline wrote a model's confidence in each row to: a number from 0 (it cannot tell) to 1 (it is
    sure), null where it scored none. A project that samples by ``model`` reads its items' scores from it, and asks no
    model for them."""

    table: str
    column: str
    model: str


class EmbeddingBinding(BaseModel):
    """A vector column rows are compared in, and the model that made its vectors, as its writer names it. Unlike a
    search's vector binding it offers no search mode, so it needs no query encoder."""

    table: str
    column: str
    model: str | None = None


class SamplingBinding(BaseModel):
    """What a corpus holds for choosing which rows are labelled next: a score column, and the embeddings rows are told
    apart by. A corpus that declares no embeddings here is compared in its default search's first vector binding."""

    scores: ScoreBinding | None = None
    embeddings: EmbeddingBinding | None = None


class FtsBinding(BaseModel):
    """A full-text indexed column. A query is tokenized by the index's own settings, its language among them, so the
    binding names none (measured on pylance 13.0.0: a Swedish index stems the query `flickor`, an English one does not)."""

    table: str
    column: str


class Search(BaseModel):
    """One SEARCHABLE table, with the bindings that make it searchable.

    Named, and a corpus may declare several, so each searchable table of a dataset can be picked, not only the
    dataset. The shape mirrors `atlas`: a named list, each entry bound to its own table. Display fields, fts and vector
    bindings are all per-TABLE, so they travel with the table rather than sit beside a single privileged one.
    """

    #: Stable key the UI and the `table=` selector use. `default` for a corpus that declares one,
    #: which is what every descriptor on disk says today.
    name: str = "default"
    row_table: str
    fts: FtsBinding | None = None
    vectors: dict[str, VectorBinding] = Field(default_factory=dict)  # mode name → binding
    filterable: list[str] = Field(default_factory=list)
    rerank: bool = False


class AtlasChannel(BaseModel):
    """One categorical colour channel on the atlas: output name ← source column.

    ``column`` names the source column directly; ``broadest_prefix`` instead
    selects the highest-numbered ``<prefix>N`` column present (the broadest
    topic layer, whose index is data-dependent) — so no ``topic_l`` literal
    lives in code. Exactly one of the two is set.
    """

    name: str
    column: str | None = None
    broadest_prefix: str | None = None

    def source(self, held: Collection[str]) -> str | None:
        """The column of a table's (``held``, their names) it reads; None where the table has none for it."""
        if self.column is not None:
            return self.column if self.column in held else None
        prefix = self.broadest_prefix
        if prefix is None:
            return None
        layers = {int(number): name for name in held if name.startswith(prefix) and (number := name.removeprefix(prefix)).isdigit()}
        return layers[max(layers)] if layers else None


class AtlasSpace(BaseModel):
    """A map of a table's rows: two number columns that place each, and the whole-number column they are grouped by, where
    one is named."""

    name: str
    x: str
    y: str
    cluster: str | None = None
    table: str
    channels: list[AtlasChannel] = Field(default_factory=list)


#: What a node type or a relationship type is called: a word, so it is written in Cypher as it stands and a node's id
#: (``<label>:<key>``) splits at its first colon. Letters of any alphabet, digits and underscores, no digit first.
GRAPH_NAME: Final = r"^[^\W\d]\w{0,63}$"
type GraphName = Annotated[str, Field(pattern=GRAPH_NAME)]


class GraphPassage(BaseModel):
    """What a node type that is not drawn says: the part of a document the drawn nodes related to it are found in, by its
    table's columns. ``start`` and ``end`` are seconds into a recording or a film."""

    model_config = ConfigDict(extra="forbid")

    document: str
    text: str
    start: str | None = None
    end: str | None = None
    title: str | None = None


class GraphNodes(BaseModel):
    """One node type of a dataset's graph: a table whose rows are its nodes, and the column that identifies each."""

    model_config = ConfigDict(extra="forbid")

    label: GraphName
    table: str
    key: str
    #: The columns a node is called by, told apart and coloured by, and ranked by (how much it is mentioned): its key, its
    #: label and how many passages it is related to where none is named.
    name: str | None = None
    type: str | None = None
    rank: str | None = None
    #: The nodes are passages of the dataset's documents, which locate the others and are not drawn.
    passage: GraphPassage | None = None

    def columns(self) -> list[str]:
        """The columns of its table it is read from, once each, its key first."""
        says = self.passage
        of_passage = (says.document, says.text, says.start, says.end, says.title) if says else ()
        return list(dict.fromkeys(c for c in (self.key, self.name, self.type, self.rank, *of_passage) if c is not None))


class GraphRelationships(BaseModel):
    """One relationship type between two node types: a table whose rows each name a node of ``source`` by ``source_key``
    and one of ``target`` by ``target_key``. A node table may hold its own (a paper's row naming the paper it cites)."""

    model_config = ConfigDict(extra="forbid")

    type: GraphName
    table: str
    source: GraphName
    target: GraphName
    source_key: str
    target_key: str
    #: The columns that say what kind a relationship is, in place of its type, and what it says.
    kind: str | None = None
    description: str | None = None


class GraphBinding(BaseModel):
    """A dataset's graph: its node types and the relationships between them, in the shape lance-csr's ``GraphConfig``
    takes (a node table is a label and a key; a relationship table a type, two node tables and two columns).

    A graph one of whose tables the dataset does not hold is not built, and says which (:meth:`absent`); one whose tables
    lack a column it names, or whose relationships could never meet a node, is refused by :func:`validate_descriptor`."""

    model_config = ConfigDict(extra="forbid")

    nodes: Annotated[list[GraphNodes], Field(min_length=1, max_length=16)]
    relationships: Annotated[list[GraphRelationships], Field(max_length=64)] = Field(default_factory=list)

    def tables(self) -> list[str]:
        """Every table it is read from, once each, as declared."""
        return list(dict.fromkeys([*(n.table for n in self.nodes), *(r.table for r in self.relationships)]))

    def absent(self, held: Container[str]) -> list[str]:
        """The tables it names that are not among ``held``."""
        return [table for table in self.tables() if table not in held]

    def columns(self) -> dict[str, dict[str, None]]:
        """The columns it reads of each table, by table, in the order it names them."""
        named: dict[str, dict[str, None]] = {table: {} for table in self.tables()}
        for node in self.nodes:
            named[node.table] |= dict.fromkeys(node.columns())
        for relationship in self.relationships:
            r = relationship
            named[r.table] |= dict.fromkeys(c for c in (r.source_key, r.target_key, r.kind, r.description) if c is not None)
        return named


class Declared(BaseModel):
    """The declared half of a descriptor. ``extra`` kept for forward compat."""

    model_config = {"extra": "allow"}

    identity: Identity
    document: DocumentBinding | None = None
    #: What the frames' table holds beside each frame, whose table and picture the ``frames`` capability names.
    frames: FrameBinding | None = None
    time: TimeBinding | None = None
    display: Display = Display()
    #: Every searchable table this corpus exposes, in declaration order. The FIRST is the default.
    searches: list[Search] = Field(default_factory=list)
    atlas: list[AtlasSpace] = Field(default_factory=list)
    #: What the corpus holds for sampling (a score column, embeddings), if anything.
    sampling: SamplingBinding | None = None
    #: The tables its graph is drawn from, if it has one.
    graph: GraphBinding | None = None

    @property
    def embeddings(self) -> EmbeddingBinding | None:
        """The vectors this corpus's rows are compared in: the ones it declares for sampling, else its default search's
        first vector binding; None for a corpus with neither."""
        if self.sampling is not None and self.sampling.embeddings is not None:
            return self.sampling.embeddings
        first = next(iter(self.search.vectors.values()), None) if self.search else None
        return None if first is None else EmbeddingBinding(table=first.table, column=first.column, model=first.model)

    capabilities: dict[str, str] = Field(default_factory=dict)  # capability → table/column it needs

    @property
    def frames_at(self) -> tuple[str, str] | None:
        """The table frames are read from and the column of their pictures; None for a corpus that declares no frames. The
        column is the ``frames`` capability's, and so is the table, but where a ``visual`` vector binding names one: frames
        and their embeddings share a table."""
        table, _, column = self.capabilities.get("frames", "").partition(".")
        if not column:
            return None
        visual = self.search.vectors.get("visual") if self.search is not None else None
        return (visual.table if visual is not None else table), column

    @model_validator(mode="before")
    @classmethod
    def _accept_single_search(cls, data: Any) -> Any:
        """`search: {...}` (what every descriptor on disk carries) becomes `searches: [{...}]`.

        A before-validator and not a migration script: descriptors are FILES, written by hand and by
        seeding scripts, and rewriting them all to land one feature would make the feature's blast
        radius the whole corpus estate. `extra="allow"` on this model makes the translation
        load-bearing rather than cosmetic — without popping the key, `search` would survive as an
        untyped extra and quietly shadow nothing while the real list stayed empty.
        """
        if not isinstance(data, dict):
            return data
        legacy = data.get("search")
        if legacy is None:
            return data
        data = dict(data)
        data.pop("search")
        # An explicit `searches` wins: a descriptor carrying both is stating the new shape, and the
        # legacy key is then a leftover rather than an instruction.
        data.setdefault("searches", [legacy])
        return data

    @computed_field
    @property
    def search(self) -> Search | None:
        """The DEFAULT searchable table, or None.

        A property, so the ~15 existing readers of `declared.search` keep working untouched — and a
        COMPUTED field, so the served JSON still carries `search` beside the new `searches`. The
        frontend reads `declared.search` today; dropping it from the wire to add a list would have
        broken every zone in the same commit that added the capability.
        """
        return self.searches[0] if self.searches else None

    def search_named(self, name: str | None) -> Search | None:
        """One declared table by name — `None` selects the default.

        Returns `None` for a name this corpus does not declare, which callers must treat as a 404
        rather than silently falling back to the default: a search that quietly answered from a
        different table than the one asked for would be a wrong answer, not a lenient one.
        """
        if name is None:
            return self.search
        return next((s for s in self.searches if s.name == name), None)

    def tables_required(self) -> set[str]:
        """Every table a declared role but the graph reads: each search's row, full-text and vector tables, the document
        table, each atlas space's table, the sampling bindings' tables, and the table each capability names
        (`<table>.<column>`). A description applies only where every one of them can be read."""
        named = {table for search in self.searches for table in (search.row_table, search.fts.table if search.fts else None) if table}
        named |= {binding.table for search in self.searches for binding in search.vectors.values()}
        named |= {space.table for space in self.atlas}
        named |= {target.partition(".")[0] for target in self.capabilities.values()}
        if self.document is not None:
            named.add(self.document.table)
        if self.sampling is not None:
            named |= {binding.table for binding in (self.sampling.scores, self.sampling.embeddings) if binding is not None}
        return named

    def tables_named(self) -> set[str]:
        """Every table a declared role reads, the graph's among them: one only the graph reads costs, where it cannot be
        read, the graph alone (:meth:`GraphBinding.absent`)."""
        return self.tables_required() | set(self.graph.tables() if self.graph is not None else ())


class DatasetDescriptor(BaseModel):
    """Merged view served to clients: dataset id + discovered tables + declared roles.

    ``declared`` is ``None`` for a dataset whose writer stamped no descriptor (or an invalid one, said in ``problem``):
    it is shown from its schema alone, as a plain table, and nothing that needs a declared role is offered on it.
    """

    id: str
    #: The source the dataset is read from (`workbench.sources`), and its kind.
    source: str
    kind: str
    tables: dict[str, TableInfo]
    declared: Declared | None
    #: Who declared ``declared``; ``None`` with it.
    declared_by: DeclaredBy | None = None
    #: Why the declared roles could not be used, when a stamp or override exists and is invalid.
    problem: str | None = None
    #: The tables the catalog lists here that could not be opened, each with the reason a person can read.
    unreadable: dict[str, str] = Field(default_factory=dict)
    #: Why the dataset cannot be annotated (its source is not marked annotatable), or ``None`` when it can.
    read_only: str | None = None
    #: A table could not be read right now: the descriptor is not kept, and the next request reads the dataset again.
    transient: bool = Field(default=False, exclude=True)
    #: The catalog's listing of its tables was cut at the workbench's bound: a table it leaves out may still exist.
    listing_truncated: bool = Field(default=False, exclude=True)
    #: The revision of the person's record the dataset was read with (`workbench.descriptors`), applied or not.
    record_revision: int | None = Field(default=None, exclude=True)
    #: The answers of the person whose record declared the roles (`workbench.lancekit.declaring`), when one did.
    person_answers: dict[str, Any] | None = Field(default=None, exclude=True)
    #: The identity each table it names had when that person set it (`workbench.descriptors.PersonDescriptor.tables`).
    person_tables: dict[str, str | None] = Field(default_factory=dict, exclude=True)
    #: Who set the record that declared the roles, as their principal, and when, when a person's did.
    person_set_by: str | None = Field(default=None, exclude=True)
    person_set_at: datetime | None = Field(default=None, exclude=True)
    #: The digest of the stamp their record overrode when it was set (:func:`stamp_digest`), or ``None`` where none stood.
    person_stamp: str | None = Field(default=None, exclude=True)
    #: Why the record a person set does not apply, or applies without its graph, where that tells the caller nothing they
    #: could not see.
    person_problem: str | None = Field(default=None, exclude=True)
    #: The descriptions people set could not be read: one that stands on this dataset may not be the one applied.
    person_unchecked: bool = Field(default=False, exclude=True)
    #: The digest of the stamp its writer left (:func:`stamp_digest`), where ``stamp`` holds one.
    stamp_digest: str | None = Field(default=None, exclude=True)
    #: The stamp its writer left, where it is one the tables hold, whether it applies or a person's record overrides it.
    stamp: Declared | None = Field(default=None, exclude=True)

    def graph_available(self) -> bool:
        """Whether it declares a graph every table of which the dataset holds."""
        return self.declared is not None and self.declared.graph is not None and not self.declared.graph.absent(self.tables)

    def capability_available(self, name: str) -> bool:
        """Whether the dataset holds what the view of the capability ``name`` reads: its table, and each column of it."""
        target = self.declared.capabilities.get(name) if self.declared is not None else None
        if target is None:
            return False
        info = self.tables.get(target.partition(".")[0])
        return info is not None and all(info.column(column) is not None for _, _, column, _, _ in _read_by(name, target) if column is not None)


def stamp_digest(written: object) -> str:
    """What tells one stamp from another: a digest of the JSON its writer left, whatever a release reads into what it does
    not state, and whatever else its table's versions wrote."""
    return hashlib.sha256(json.dumps(written, sort_keys=True).encode()).hexdigest()


#: A column a description gives a role to: the role, its table, its name, what it is there, and the kind it must be.
type _Named = tuple[str, str, str | None, str, Kind]


def _unfit(named: Iterable[_Named], tables: dict[str, TableInfo]) -> list[str]:
    """The columns of ``named`` the tables hold as another kind than their role takes, each by its role, its type and what
    it must be. A column no table holds is not told here."""
    return [
        f"{role}: {table}.{name}, {what}, is {column.arrow_type}, not {kind.called}"
        for role, table, name, what, kind in named
        if name is not None and (info := tables.get(table)) is not None and (column := info.column(name)) is not None and not kind.holds(column)
    ]


def _read_by(capability: str, target: str) -> list[_Named]:
    """Each column the view of ``capability`` reads of the table its ``target`` names, by the one the target names and the
    contract of its table (`workbench.lancekit.capability_tables`)."""
    table, _, named = target.partition(".")
    column = named or None
    match capability:
        case "frames":
            return [(capability, table, column, "a frame's picture", kinds.PICTURE)]
        case "captions":
            return [(capability, table, column, "a frame's caption", kinds.SHOWN)]
        case "alignments":
            return [(capability, table, column, "the word timings", kinds.TIMED_WORDS)]
        case "topics":
            return [
                (capability, table, column or capability_tables.TOPIC_HIERARCHY, "the topic tree", kinds.TREE),
                (capability, table, capability_tables.TOPIC_LAYERS, "how many layers it has", kinds.COUNT),
                (capability, table, capability_tables.TOPIC_CHUNKS, "how many chunks it counts", kinds.COUNT),
            ]
        case "diarization":
            return [
                (capability, table, capability_tables.TURN_DOC, "the document of a turn", kinds.KEY),
                (capability, table, capability_tables.TURN_ID, "the number of a turn", kinds.ANY),
                (capability, table, capability_tables.TURN_SPEAKER, "the speaker of a turn", kinds.SINGLE),
                (capability, table, capability_tables.TURN_START, "the start of a turn", kinds.SECONDS),
                (capability, table, capability_tables.TURN_END, "the end of a turn", kinds.NUMBER),
            ]
        case _:
            return [(capability, table, column, "what it names", kinds.ANY)]


def _text_or_type(column: ColumnInfo) -> str:
    """What a key column holds, for two of them to be compared: text, however Arrow lays it out, or its integer type."""
    return "text" if column.text else column.arrow_type


def _graph_problems(graph: GraphBinding, tables: dict[str, TableInfo]) -> list[str]:
    """What of ``graph`` the tables the dataset holds contradict; a table it does not hold leaves the graph not built
    (:meth:`GraphBinding.absent`), and contradicts nothing."""
    problems = [
        f"graph: {table}.{column} missing"
        for table, columns in graph.columns().items()
        if (info := tables.get(table)) is not None
        for column in columns
        if info.column(column) is None
    ]
    named: list[_Named] = []
    for node in graph.nodes:
        of, says = f"of {node.label!r}", node.passage
        named += [
            ("graph", node.table, node.key, f"the key {of}", kinds.KEY),
            ("graph", node.table, node.name, f"the name {of}", kinds.KEY),
            ("graph", node.table, node.type, f"the type {of}", kinds.TEXT),
            ("graph", node.table, node.rank, f"the rank {of}", kinds.WHOLE),
        ]
        if says is not None:
            named += [
                ("graph", node.table, says.document, f"the document {of}", kinds.KEY),
                ("graph", node.table, says.text, f"the text {of}", kinds.TEXT),
                ("graph", node.table, says.start, f"the start {of}", kinds.NUMBER),
                ("graph", node.table, says.end, f"the end {of}", kinds.NUMBER),
                ("graph", node.table, says.title, f"the title {of}", kinds.TEXT),
            ]
    for relationship in graph.relationships:
        of = f"of {relationship.type!r}"
        named += [
            ("graph", relationship.table, relationship.kind, f"the kind {of}", kinds.TEXT),
            ("graph", relationship.table, relationship.description, f"the description {of}", kinds.TEXT),
        ]
    problems += _unfit(named, tables)
    keys: dict[str, tuple[GraphNodes, str | None]] = {}
    for node in graph.nodes:
        # The engine compares labels, and relationship types, without their case.
        if node.label.lower() in {label.lower() for label in keys}:
            problems.append(f"graph: node type {node.label!r} is declared twice")
        info = tables.get(node.table)
        key = info.column(node.key) if info else None
        keys[node.label] = (node, _text_or_type(key) if key else None)
    if all(node.passage is not None for node in graph.nodes):
        problems.append("graph: every node type is a passage, so nothing of it is drawn")
    joins: set[tuple[str, str, str]] = set()
    for relationship in graph.relationships:
        r = relationship
        if (join := (r.type.lower(), r.source.lower(), r.target.lower())) in joins:
            problems.append(f"graph: relationship {r.type!r} from {r.source!r} to {r.target!r} is declared twice")
        joins.add(join)
        for label, column in ((r.source, r.source_key), (r.target, r.target_key)):
            if label not in keys:
                problems.append(f"graph: relationship {r.type!r} names the node type {label!r}, which the graph does not declare")
                continue
            node, key_type = keys[label]
            info = tables.get(r.table)
            end = info.column(column) if info else None
            if end is not None and key_type is not None and _text_or_type(end) != key_type:
                problems.append(f"graph: {r.table}.{column} is {_text_or_type(end)}, not {key_type} as {node.table}.{node.key}, the key of {label!r} it names")
    return problems


def _role_problems(declared: Declared, tables: dict[str, TableInfo]) -> list[str]:
    """The columns ``declared`` names, its graph's aside, whose kind the views of their role fail on, draw nothing of or
    show as no words. One they read, if oddly (a number as a title), is let be, since a refusal takes every view of the
    dataset away. A title, a detail and a filter are read in each table that holds the column, and left out where none
    does."""
    identity, document, display, time = declared.identity, declared.document, declared.display, declared.time
    named: list[_Named] = []
    for search in declared.searches:
        role, table = f"search {search.name!r}", search.row_table
        named += [("identity", table, key, "an item key", kinds.KEY) for key in identity.key_fields]
        named.append(("identity", table, identity.doc_key, "the document key", kinds.KEY))
        if time is not None:
            named += [("time", table, time.start, "the start", kinds.SECONDS), ("time", table, time.end, "the end", kinds.SECONDS)]
        named.append(("display", table, display.body, "the body", kinds.SINGLE))
        if search.fts is not None:
            named.append((role, search.fts.table, search.fts.column, "the text searched", kinds.SEARCHED))
        named += [(role, v.table, v.caption_source, f"the caption of {mode!r}", kinds.SEARCHED) for mode, v in search.vectors.items()]
        named += [(role, table, field, "a filter", kinds.COMPARED) for field in search.filterable if field != capability_tables.TOPIC_FILTER]
    if document is not None:
        named += [
            ("identity", document.table, identity.doc_key, "the document key", kinds.KEY),
            ("document", document.table, document.mime, "the media type", kinds.TEXT),
            ("document", document.table, document.thumbnail, "the thumbnail", kinds.PICTURE),
            ("document", document.table, document.thumbnail_mime, "the thumbnail's media type", kinds.TEXT),
        ]
    if declared.frames is not None and declared.frames_at is not None:
        table, _ = declared.frames_at
        named += [
            ("frames", table, declared.frames.thumbnail, "a frame's thumbnail", kinds.PICTURE),
            ("frames", table, declared.frames.thumbnail_mime, "the thumbnail's media type", kinds.TEXT),
        ]
    for table in dict.fromkeys([*(search.row_table for search in declared.searches), *([document.table] if document is not None else [])]):
        named += [("display", table, title, "a title", kinds.SHOWN) for title in display.title]
        named.append(("display", table, display.caption, "the caption", kinds.SHOWN))
        named += [("display", table, detail.field, "a detail", kinds.SHOWN) for detail in display.metadata]
    for space in declared.atlas:
        role, table = f"atlas space {space.name!r}", space.table
        named += [
            (role, table, space.x, "the x", kinds.PLACE),
            (role, table, space.y, "the y", kinds.PLACE),
            (role, table, space.cluster, "the groups", kinds.GROUP),
        ]
        held = [column.name for column in tables[table].columns] if table in tables else []
        named += [(role, table, channel.source(held), f"the colour {channel.name!r}", kinds.SINGLE) for channel in space.channels]
    named += [column for capability, target in declared.capabilities.items() for column in _read_by(capability, target)]
    # A column in one role of several searches is told once.
    return list(dict.fromkeys(_unfit(named, tables)))


def _twice(names: Iterable[str]) -> list[str]:
    """The names given more than once."""
    return [name for name, times in Counter(names).items() if times > 1]


def validate_descriptor(declared: Declared, tables: dict[str, TableInfo]) -> list[str]:
    """The P2.2 cross-check: declared roles must exist in the live schema, and hold what their views read.

    Returns the list of violations (empty = valid). Callers decide whether to
    raise; the loader logs and refuses to serve an invalid descriptor.
    """
    problems: list[str] = []

    # A search, a map and a map's colour are each chosen by name, so the second of a name could never be, and which one
    # is would rest on the order they are declared in.
    problems += [f"search {name!r} is declared twice" for name in _twice(search.name for search in declared.searches)]
    problems += [f"atlas space {name!r} is declared twice" for name in _twice(space.name for space in declared.atlas)]
    for space in declared.atlas:
        problems += [f"atlas space {space.name!r}: the colour {name!r} is declared twice" for name in _twice(channel.name for channel in space.channels)]

    # EVERY declared searchable table, not just the default. A corpus can now expose several, and a
    # second one whose row table does not exist would otherwise load fine and 500 the first time
    # anyone selected it.
    for search in declared.searches:
        info = tables.get(search.row_table)
        if info is None:
            problems.append(f"search {search.name!r}: row_table {search.row_table!r} does not exist")
            continue
        for key in declared.identity.key_fields:
            if info.column(key) is None:
                problems.append(f"identity field {key!r} missing from {search.row_table!r}")
        # An item is opened in the player by its document.
        if info.column(declared.identity.doc_key) is None and declared.identity.doc_key not in declared.identity.key_fields:
            problems.append(f"document key {declared.identity.doc_key!r} missing from {search.row_table!r}")

    # A span is read in each search's row table that holds it; one none holds would leave every item untimed.
    rows = [info for search in declared.searches if (info := tables.get(search.row_table)) is not None]
    for term, column in (("start", declared.time.start), ("end", declared.time.end)) if declared.time and rows else ():
        if all(info.column(column) is None for info in rows):
            problems.append(f"time.{term} {column!r} is not a column of {' or '.join(repr(info.name) for info in rows)}")

    if declared.document is not None:
        doc_table = tables.get(declared.document.table)
        if doc_table is None:
            problems.append(f"document.table {declared.document.table!r} does not exist")
        else:
            # A document, its media and its thumbnail are each found by it.
            if doc_table.column(declared.identity.doc_key) is None:
                problems.append(f"document key {declared.identity.doc_key!r} missing from {declared.document.table!r}")
            blob_col = doc_table.column(declared.document.media_blob)
            if blob_col is None:
                problems.append(f"document.media_blob {declared.document.media_blob!r} missing")
            elif not blob_col.is_blob:
                problems.append(f"document.media_blob {declared.document.media_blob!r} is not a lance.blob.v2 column")
            # Each is read as a column when a document's media is signed, so one that names none is refused here, when
            # the dataset opens, rather than failing that read.
            for role in ("mime", "thumbnail", "thumbnail_mime"):
                column = getattr(declared.document, role)
                if column is not None and doc_table.column(column) is None:
                    problems.append(f"document.{role} {column!r} is not a column of {declared.document.table!r}")
            # Each term is an int32, `AVRational`'s width and the labels' `time_base_num`/`time_base_den`, so a term the
            # media states is held whole and read back as the number it was.
            if (time_base := declared.document.time_base) is not None:
                for term, column in (("num", time_base.num), ("den", time_base.den)):
                    info = doc_table.column(column)
                    if info is None:
                        problems.append(f"document.time_base.{term} {column!r} is not a column of {declared.document.table!r}")
                    elif info.arrow_type != "int32":
                        problems.append(f"document.time_base.{term} {column!r} is {info.arrow_type}, not int32")

    if declared.frames is not None:
        for role in ("thumbnail", "thumbnail_mime"):
            column = getattr(declared.frames, role)
            if column is None:
                continue
            if declared.frames_at is None:
                problems.append(f"frames.{role} {column!r} is of no table: the frames capability names none")
            elif (info := tables.get(declared.frames_at[0])) is not None and info.column(column) is None:
                problems.append(f"frames.{role} {column!r} is not a column of {info.name!r}")

    for search in declared.searches:
        for mode, binding in search.vectors.items():
            info = tables.get(binding.table)
            column = info.column(binding.column) if info else None
            if column is None:
                problems.append(f"vector binding {mode!r}: {binding.table}.{binding.column} missing")
            elif column.vector_dim != binding.dim:
                problems.append(f"vector binding {mode!r}: {binding.table}.{binding.column} dim {column.vector_dim} != declared {binding.dim}")
            if info is not None and binding.caption_source is not None and info.column(binding.caption_source) is None:
                problems.append(f"vector binding {mode!r}: {binding.table}.{binding.caption_source} missing")
        if search.fts is not None:
            info = tables.get(search.fts.table)
            if info is None or info.column(search.fts.column) is None:
                problems.append(f"fts binding: {search.fts.table}.{search.fts.column} missing")

    sampling = declared.sampling
    for role, binding in (("scores", sampling.scores), ("embeddings", sampling.embeddings)) if sampling else ():
        if binding is None:
            continue
        info = tables.get(binding.table)
        column = info.column(binding.column) if info else None
        if info is None or column is None:
            problems.append(f"sampling.{role}: {binding.table}.{binding.column} missing")
            continue
        if role == "scores" and column.arrow_type not in ("float", "double", "halffloat"):
            problems.append(f"sampling.scores: {binding.table}.{binding.column} is {column.arrow_type}, not a number from 0 to 1")
        if role == "embeddings" and column.vector_dim is None:
            problems.append(f"sampling.embeddings: {binding.table}.{binding.column} is {column.arrow_type}, not a vector column")
        # Rows are found by the corpus's identity, so the table must name a row by it.
        problems.extend(
            f"sampling.{role}: identity field {key!r} missing from {binding.table!r}" for key in declared.identity.key_fields if info.column(key) is None
        )

    for space in declared.atlas:
        info = tables.get(space.table)
        # A point names its document, which the map's labels and pictures are found by.
        for col in (space.x, space.y, *([space.cluster] if space.cluster is not None else []), declared.identity.doc_key):
            if info is None or info.column(col) is None:
                problems.append(f"atlas space {space.name!r}: column {col!r} missing from {space.table!r}")

    problems += _role_problems(declared, tables)
    if declared.graph is not None:
        problems += _graph_problems(declared.graph, tables)

    return problems
