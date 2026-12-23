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
FixedSizeList column with the declared dimension.
"""

from __future__ import annotations

import hashlib
import json
import logging
from collections.abc import Callable, Container
from datetime import datetime
from enum import StrEnum
from typing import Annotated, Any, Final, Literal

from pydantic import BaseModel, ConfigDict, Field, computed_field, model_validator

from workbench.lancekit.introspect import ColumnInfo, TableInfo


logger = logging.getLogger(__name__)

_INTEGER_TYPES: Final = frozenset({"int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64"})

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
    """Row identity: the key fields (in order) and the doc-key whitelist pattern."""

    key_fields: list[str]
    doc_key: str = "doc_id"
    doc_key_pattern: str = r"^[A-Za-z0-9_-]{1,64}$"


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


class AtlasSpace(BaseModel):
    name: str
    x: str
    y: str
    cluster: str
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
        if self.declared is None:
            return False
        target = self.declared.capabilities.get(name)
        if target is None:
            return False
        table, _, column = target.partition(".")
        info = self.tables.get(table)
        if info is None:
            return False
        return column == "" or info.column(column) is not None


def stamp_digest(stamp: Declared | None) -> str | None:
    """What tells one stamp from another: a digest of what it declares as its writer left it, before the graph it names by
    the published contract is read into a binding (`workbench.lancekit.graph_contract`), whatever else its table's
    versions wrote."""
    if stamp is None:
        return None
    declares = stamp.model_dump(mode="json")
    if stamp.graph is None:
        # A role a stamp does not give is no part of what it says: naming it would tell every stamp written before the
        # role existed from the one a person's record was set over.
        del declares["graph"]
    return hashlib.sha256(json.dumps(declares, sort_keys=True).encode()).hexdigest()


def _text_or_type(column: ColumnInfo) -> str:
    """What a key column holds, for two of them to be compared: text, however Arrow lays it out, or its integer type."""
    return "text" if column.text else column.arrow_type


def _is_key(column: ColumnInfo) -> bool:
    return column.text or column.arrow_type in _INTEGER_TYPES


def _is_text(column: ColumnInfo) -> bool:
    return column.text


def _is_whole(column: ColumnInfo) -> bool:
    return column.arrow_type in _INTEGER_TYPES


def _is_number(column: ColumnInfo) -> bool:
    return column.arrow_type in _INTEGER_TYPES or column.arrow_type in ("float", "double", "halffloat")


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
    held: list[tuple[str, str | None, str, Callable[[ColumnInfo], bool], str]] = []
    for node in graph.nodes:
        of, says = f"of {node.label!r}", node.passage
        held += [
            (node.table, node.key, f"the key {of}", _is_key, "text or a whole number"),
            (node.table, node.name, f"the name {of}", _is_key, "text or a whole number"),
            (node.table, node.type, f"the type {of}", _is_text, "text"),
            (node.table, node.rank, f"the rank {of}", _is_whole, "a whole number"),
        ]
        if says is not None:
            held += [
                (node.table, says.document, f"the document {of}", _is_key, "text or a whole number"),
                (node.table, says.text, f"the text {of}", _is_text, "text"),
                (node.table, says.start, f"the start {of}", _is_number, "a number"),
                (node.table, says.end, f"the end {of}", _is_number, "a number"),
                (node.table, says.title, f"the title {of}", _is_text, "text"),
            ]
    for relationship in graph.relationships:
        of = f"of {relationship.type!r}"
        held += [
            (relationship.table, relationship.kind, f"the kind {of}", _is_text, "text"),
            (relationship.table, relationship.description, f"the description {of}", _is_text, "text"),
        ]
    problems += [
        f"graph: {table}.{name}, {what}, is {column.arrow_type}, not {must}"
        for table, name, what, holds, must in held
        if name is not None and (info := tables.get(table)) is not None and (column := info.column(name)) is not None and not holds(column)
    ]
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


def validate_descriptor(declared: Declared, tables: dict[str, TableInfo]) -> list[str]:
    """The P2.2 cross-check: declared roles must exist in the live schema.

    Returns the list of violations (empty = valid). Callers decide whether to
    raise; the loader logs and refuses to serve an invalid descriptor.
    """
    problems: list[str] = []

    # EVERY declared searchable table, not just the default. A corpus can now expose several, and a
    # second one whose row table does not exist would otherwise load fine and 500 the first time
    # anyone selected it.
    seen_names: set[str] = set()
    for search in declared.searches:
        if search.name in seen_names:
            # Names are the `table=` selector's keys, so a duplicate makes the selector ambiguous —
            # and the one it resolves to would depend on declaration order, invisibly.
            problems.append(f"search {search.name!r} is declared twice")
        seen_names.add(search.name)

        info = tables.get(search.row_table)
        if info is None:
            problems.append(f"search {search.name!r}: row_table {search.row_table!r} does not exist")
            continue
        for key in declared.identity.key_fields:
            if info.column(key) is None:
                problems.append(f"identity field {key!r} missing from {search.row_table!r}")

    if declared.document is not None:
        doc_table = tables.get(declared.document.table)
        if doc_table is None:
            problems.append(f"document.table {declared.document.table!r} does not exist")
        else:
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

    for search in declared.searches:
        for mode, binding in search.vectors.items():
            info = tables.get(binding.table)
            column = info.column(binding.column) if info else None
            if column is None:
                problems.append(f"vector binding {mode!r}: {binding.table}.{binding.column} missing")
            elif column.vector_dim != binding.dim:
                problems.append(f"vector binding {mode!r}: {binding.table}.{binding.column} dim {column.vector_dim} != declared {binding.dim}")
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
        for col in (space.x, space.y, space.cluster):
            if info is None or info.column(col) is None:
                problems.append(f"atlas space {space.name!r}: column {col!r} missing from {space.table!r}")

    if declared.graph is not None:
        problems += _graph_problems(declared.graph, tables)

    return problems
