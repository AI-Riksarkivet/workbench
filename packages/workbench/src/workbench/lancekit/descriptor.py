"""The dataset descriptor — declared semantic roles + discovered facts, merged.

The *declared* half (LANCE_MEDIA_MERGE §4.2) carries what introspection cannot
know: which fields form row identity, which table/column serve the media
bytes, what to display, how search modes bind to vector columns. It is DATA —
read from a config file in ``config/descriptors/<dataset>.json`` (override,
for datasets we can't rewrite) or from the ``lance_media.descriptor`` schema-
metadata key stamped at table-create time.

:func:`fit_descriptor` holds it against the tables as they are read: a role whose
column is gone, or of a kind its views cannot read, is left out by itself and said,
and only what every role rests on leaves the whole description unused.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
from collections import Counter
from collections.abc import Collection, Hashable, Iterable, Mapping, Sequence
from collections.abc import Set as AbstractSet
from datetime import datetime
from enum import StrEnum
from typing import Annotated, Any, Final, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, computed_field, field_validator, model_validator

from workbench.lancekit import capability_tables
from workbench.lancekit import column_kinds as kinds
from workbench.lancekit.column_kinds import Kind
from workbench.lancekit.introspect import DISTANCE_COLUMN, SCORE_COLUMN, ColumnInfo, TableInfo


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


#: The column of a hit, whichever service answers it, that names the declared search whose rows it is of.
HIT_SEARCH: Final = "_table"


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
    #: Those of its ``channels``, by name, that say what a point is about, the broadest first: its regions are named by them,
    #: the finer ones as the reader comes closer.
    topics: list[str] = Field(default_factory=list)

    def topic_channels(self) -> list[AtlasChannel]:
        """The channels its ``topics`` name, in their order."""
        by_name = {channel.name: channel for channel in self.channels}
        return [by_name[name] for name in self.topics if name in by_name]


#: The x of an atlas told by its three names, ``<stem>_x``, ``<stem>_y`` and ``<stem>_cluster``.
ATLAS_X: Final = re.compile(r"^(?P<stem>.+)_x$")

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

    One of whose tables the dataset does not hold, whose tables lack a column it names, or whose relationships could never
    meet a node, is left out whole and says so (:func:`fit_descriptor`)."""

    model_config = ConfigDict(extra="forbid")

    nodes: Annotated[list[GraphNodes], Field(min_length=1, max_length=16)]
    relationships: Annotated[list[GraphRelationships], Field(max_length=64)] = Field(default_factory=list)

    def tables(self) -> list[str]:
        """Every table it is read from, once each, as declared."""
        return list(dict.fromkeys([*(n.table for n in self.nodes), *(r.table for r in self.relationships)]))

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
        """The table frames are read from and the column of their pictures, as the ``frames`` capability names them; None
        for a corpus that declares no frames."""
        table, _, column = self.capabilities.get("frames", "").partition(".")
        return (table, column) if column else None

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
        """The tables every role rests on, the items' (the first search's) and their documents': a description applies only
        where each can be read, and a role read from any other falls alone (:func:`fit_descriptor`)."""
        items = {self.search.row_table} if self.search is not None else set[str]()
        return items | ({self.document.table} if self.document is not None else set())

    def tables_named(self) -> set[str]:
        """Every table a declared role reads: each search's row, full-text and vector tables, the document table, each atlas
        space's table, the sampling bindings' tables, the table each capability names (`<table>.<column>`) and the
        graph's."""
        named = {table for search in self.searches for table in (search.row_table, search.fts.table if search.fts else None) if table}
        named |= {binding.table for search in self.searches for binding in search.vectors.values()}
        named |= {space.table for space in self.atlas}
        named |= {target.partition(".")[0] for target in self.capabilities.values()}
        if self.document is not None:
            named.add(self.document.table)
        if self.sampling is not None:
            named |= {binding.table for binding in (self.sampling.scores, self.sampling.embeddings) if binding is not None}
        return named | set(self.graph.tables() if self.graph is not None else ())

    def without(self, tables: AbstractSet[str]) -> Self:
        """These roles but for each read from one of ``tables``, none of them one every role rests on
        (:meth:`tables_required`)."""
        sampling = self.sampling
        if sampling is not None:
            scores, embeddings = (None if b is not None and b.table in tables else b for b in (sampling.scores, sampling.embeddings))
            sampling = sampling.model_copy(update={"scores": scores, "embeddings": embeddings}) if scores or embeddings else None
        capabilities = {name: target for name, target in self.capabilities.items() if target.partition(".")[0] not in tables}
        searches = [
            s.model_copy(update={"vectors": {mode: v for mode, v in s.vectors.items() if v.table not in tables}})
            for s in self.searches
            if s.row_table not in tables
        ]
        return self.model_copy(
            update={
                "searches": searches,
                "atlas": [space for space in self.atlas if space.table not in tables],
                "capabilities": capabilities,
                "frames": self.frames if "frames" in capabilities else None,
                "sampling": sampling,
                "graph": None if self.graph is not None and not tables.isdisjoint(self.graph.tables()) else self.graph,
            }
        )


def place_of(declared: Declared) -> AtlasSpace | None:
    """The atlas the items' own x, y and groups say: the first drawn from their table whose columns are not named as one
    (:data:`ATLAS_X`), else the first drawn from it. Every other a descriptor declares is kept or left out whole
    (`workbench.lancekit.suggestion.AtlasOption`)."""

    def told(space: AtlasSpace) -> bool:
        stem = found["stem"] if (found := ATLAS_X.match(space.x)) else None
        return stem is not None and (space.y, space.cluster) == (f"{stem}_y", f"{stem}_cluster")

    items = declared.search.row_table if declared.search is not None else None
    own = [space for space in declared.atlas if space.table == items]
    return next((space for space in own if not told(space)), next(iter(own), None))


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
    #: Why a description that exists is not used at all, where none is.
    problem: str | None = None
    #: Each role of the description that applies that its tables do not hold, or that this caller cannot read, by the path
    #: its editor names it by, with why in a person's words (:attr:`Fitted.left_out`).
    left_out: dict[str, str] = Field(default_factory=dict)
    #: What is wrong with the tables in each, for a place that names the role itself.
    faults: dict[str, Fault] = Field(default_factory=dict)
    #: That description with the roles left out: what a request may name by it (a search's mode, a filter) though nothing
    #: answers it. It may name a table this caller is not told of, which ``left_out`` never does.
    whole: Declared | None = Field(default=None, exclude=True)
    #: The tables the catalog lists here that could not be opened, each with the reason a person can read.
    unreadable: dict[str, str] = Field(default_factory=dict)
    #: Those of them whose own state is why no description can be used.
    rests_on_unreadable: list[str] = Field(default_factory=list, exclude=True)
    #: The tables this caller may be told of: those above, and those the pipeline's stamp names, which is on a table they
    #: opened. A person's record may name others (`workbench.lancekit.registry.unknown_to`).
    known_tables: frozenset[str] = Field(default=frozenset(), exclude=True)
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
    #: Why the record a person set does not apply, where that tells the caller nothing they could not see.
    person_problem: str | None = Field(default=None, exclude=True)
    #: The descriptions people set could not be read: one that stands on this dataset may not be the one applied.
    person_unchecked: bool = Field(default=False, exclude=True)
    #: The digest of the stamp its writer left (:func:`stamp_digest`), where ``stamp`` holds one.
    stamp_digest: str | None = Field(default=None, exclude=True)
    #: The stamp its writer left, as far as the tables hold it, whether it applies or a person's record overrides it.
    stamp: Declared | None = Field(default=None, exclude=True)
    #: That stamp as its writer left it.
    whole_stamp: Declared | None = Field(default=None, exclude=True)

    def views(self) -> list[str]:
        """What the dataset can show of what its description names and its tables hold: each capability, and ``graph`` where
        it has one."""
        if self.declared is None:
            return []
        return [*self.declared.capabilities, *(["graph"] if self.declared.graph is not None else [])]

    @property
    def documents_kind(self) -> Literal["image", "audio", "video", "text"] | None:
        """What each document is; None for a dataset that declares none. Undeclared, it is told as the player tells it
        (`DocumentBinding`): a timed corpus is video, any other images. One described with times its tables hold no more is
        timed still."""
        if self.declared is None or self.declared.document is None:
            return None
        timed = self.declared.time is not None or "search.time" in self.left_out
        return self.declared.document.kind or ("video" if timed else "image")

    def why_without(self, *roles: str) -> str | None:
        """Why nothing is answered by ``roles``, each what a role's path begins with, though the description names one of
        them (:attr:`left_out`); ``None`` where it names none."""
        return "; ".join(why for path, why in self.left_out.items() if path.startswith(roles)) or None


def stamp_digest(written: object) -> str:
    """What tells one stamp from another: a digest of the JSON its writer left, whatever a release reads into what it does
    not state, and whatever else its table's versions wrote."""
    return hashlib.sha256(json.dumps(written, sort_keys=True).encode()).hexdigest()


class Fault(BaseModel):
    """What is wrong with the tables a role is read from, for a place that names the role itself."""

    model_config = ConfigDict(frozen=True)

    #: "body is not in lines".
    text: str
    #: The columns the role names that are at fault, where that is what is wrong.
    columns: list[str] = Field(default_factory=list)
    #: The table is another one made under its name (:data:`MADE_AGAIN`), which describing the dataset again takes.
    made_again: bool = False


class Fitted(BaseModel):
    """What of a description the tables of its dataset hold (:func:`fit_descriptor`)."""

    model_config = ConfigDict(frozen=True)

    #: The description without the roles left out; ``None`` where one that every other rests on does not hold.
    declared: Declared | None
    #: What does not hold where ``declared`` is ``None``, by its role.
    unusable: dict[str, str] = Field(default_factory=dict)
    #: Why each role left out is, by the path the description's editor gives it (`workbench.lancekit.declaring.CHOICES`):
    #: ``vectors.<table>.<column>`` for vectors, ``atlas.<name>`` for an atlas that is not the items' own and for a colour
    #: of any, ``search.other`` for what a search but the first says.
    left_out: dict[str, str] = Field(default_factory=dict)
    #: The same as what is wrong with the tables, for a place that names the role.
    faults: dict[str, Fault] = Field(default_factory=dict)


#: The end of a sentence about a table that is not the one a person described.
MADE_AGAIN: Final = "was made again since the description was set"


def unread(unreadable: Mapping[str, str]) -> dict[str, str | None]:
    """The tables of a dataset that could not be opened, each with why, as :func:`fit_descriptor` takes them."""
    return {name: f"cannot be read: {reason}" for name, reason in unreadable.items()}


def fit_descriptor(declared: Declared, tables: Mapping[str, TableInfo], kept_out: Mapping[str, str | None] | None = None, *, then: bool = False) -> Fitted:
    """``declared`` as far as the dataset's ``tables`` hold it: the one place that decides which of its roles are read.

    Every role rests on the table of the items (the first search's), the item key, the document key and, where documents
    are declared, their table and its media: with one of these gone, or of a kind no view reads, the description is not
    used. Every other role stands or falls by itself, and one left out is said in words a person reads.

    ``kept_out`` are the tables no role may be read from though the dataset has them, each with the end of the sentence
    that says why (:func:`unread`). ``None`` leaves such a role out without a word, for a reader who may not know the
    table is there. ``then`` says it of tables as they were, which newer versions have followed.
    """
    return _Fitting(declared, tables, kept_out or {}, then=then).fitted()


_CHOSEN_BY_NAME: Final = "and one is chosen by its name"
#: The words of a sentence about tables as they were.
_THEN: Final = {"is": "was", "are": "were", "holds": "held", "hold": "held", "has": "had"}


class _Naming(StrEnum):
    """How a sentence says which columns a role names."""

    #: "the searched text, the column body, is …"
    BESIDE = "beside"
    #: "the details a and b are …": the columns are the role's, each by itself.
    AS = "as"
    #: "the x column of the atlas, north, is …"
    OF_A_COLUMN = "of a column"


class _Role(BaseModel):
    """A role as a sentence begins with it."""

    model_config = ConfigDict(frozen=True)

    says: str
    #: Its name for several columns, where it takes any number of them.
    many: str = ""
    plural: bool = False
    naming: _Naming = _Naming.BESIDE
    #: What ends in the column, where no name of the role does: "items are compared by".
    by: str = ""

    def of(self, columns: Sequence[str]) -> tuple[str, bool]:
        """The sentence's beginning for ``columns``, and whether what follows is said of several things."""
        if self.by:
            return f"{self.by} the {_columns(columns)}, which", len(columns) > 1
        if self.naming is _Naming.AS:
            return f"{self.many if len(columns) > 1 else self.says} {_listed(columns)}", len(columns) > 1
        if self.naming is _Naming.OF_A_COLUMN:
            return f"{self.says}, {_listed(columns)},", False
        return f"{self.says}, the {_columns(columns)},", self.plural


def _several(says: str, many: str) -> _Role:
    return _Role(says=says, many=many, naming=_Naming.AS)


class _View(BaseModel):
    """What the view of a capability reads of the table the capability names (`workbench.lancekit.capability_tables`)."""

    model_config = ConfigDict(frozen=True)

    role: str
    says: _Role
    #: What the column it names holds (``<table>.<column>``), and the one read where it names none; ``None`` for a view that
    #: reads a table's own columns alone.
    named: Kind | None = None
    column: str = ""
    #: The columns every table of its shape is read by.
    needs: dict[str, Kind] = Field(default_factory=dict)
    #: Whether each row is one item's, named by the item key.
    of_items: bool = False


_FRAME: Final = {capability_tables.FRAME_INDEX: kinds.NUMBER}
_VIEWS: Final[dict[str, _View]] = {
    "frames": _View(role="frames", says=_Role(says="the frames", plural=True), named=kinds.PICTURE, needs=_FRAME, of_items=True),
    "captions": _View(role="captions", says=_Role(says="the captions of the frames", plural=True), named=kinds.SHOWN, needs=_FRAME, of_items=True),
    "alignments": _View(role="search.alignments", says=_Role(says="the word timings", plural=True), named=kinds.TIMED_WORDS),
    "topics": _View(
        role="topics",
        says=_Role(says="the topic tree"),
        named=kinds.TREE,
        column=capability_tables.TOPIC_HIERARCHY,
        needs={capability_tables.TOPIC_LAYERS: kinds.COUNT, capability_tables.TOPIC_CHUNKS: kinds.COUNT},
    ),
    "diarization": _View(
        role="diarization",
        says=_Role(says="the speaker turns", plural=True),
        needs={
            capability_tables.TURN_DOC: kinds.KEY,
            capability_tables.TURN_ID: kinds.ANY,
            capability_tables.TURN_SPEAKER: kinds.SINGLE,
            capability_tables.TURN_START: kinds.SECONDS,
            capability_tables.TURN_END: kinds.NUMBER,
        },
    ),
}


def _listed(names: Sequence[str]) -> str:
    """``names`` as a sentence lists them: "a", "a and b", "a, b and c"."""
    return " and ".join([", ".join(names[:-1]), names[-1]] if len(names) > 1 else names)


def _columns(names: Sequence[str]) -> str:
    return f"column{'s' if len(names) > 1 else ''} {_listed(names)}"


def _any_of(tables: Sequence[TableInfo]) -> str:
    """``tables`` as a sentence says none of them: "a", "a or b", "a, b or c"."""
    names = [info.name for info in tables]
    return " or ".join([", ".join(names[:-1]), names[-1]] if len(names) > 1 else names)


def _text_or_type(column: ColumnInfo) -> str:
    """What a key column holds, for two of them to be compared: text, however Arrow lays it out, or its integer type."""
    return "text" if column.text else column.arrow_type


class _Fitting:
    """One description held against the tables of its dataset. A check answers what of a role holds, and notes under the
    role why the rest does not."""

    def __init__(self, declared: Declared, tables: Mapping[str, TableInfo], kept_out: Mapping[str, str | None], *, then: bool) -> None:
        self._declared = declared
        self._tables = {name: info for name, info in tables.items() if name not in kept_out}
        self._kept_out = kept_out
        #: Each role's reasons, once each, in the order they were found.
        self._whys: dict[str, dict[str, None]] = {}
        self._faults: dict[str, dict[str, Fault]] = {}
        self._then = then

    def fitted(self) -> Fitted:
        if not self._rests():
            return Fitted(declared=None, unusable=self._joined(self._whys))
        searches = self._searches()
        rows = [self._tables[search.row_table] for search in searches]
        document, documents = self._document()
        capabilities = {name: target for name, target in self._declared.capabilities.items() if self._capability(name, target, rows)}
        fits = {
            "document": document,
            "frames": self._frames(capabilities),
            "time": self._time(rows),
            "display": self._display(rows, documents),
            "searches": searches,
            "atlas": self._atlas(),
            "sampling": self._sampling(),
            "graph": self._graph(),
            "capabilities": capabilities,
        }
        return Fitted(
            declared=self._declared.model_copy(update=fits),
            left_out=self._joined(self._whys),
            faults={role: self._fault(list(said.values())) for role, said in self._faults.items()},
        )

    @staticmethod
    def _joined(said: Mapping[str, Iterable[str]]) -> dict[str, str]:
        return {role: "; ".join(whys) for role, whys in said.items()}

    @staticmethod
    def _fault(faults: Sequence[Fault]) -> Fault:
        return Fault(
            text="; ".join(fault.text for fault in faults),
            columns=list(dict.fromkeys(column for fault in faults for column in fault.columns)),
            made_again=all(fault.made_again for fault in faults),
        )

    def _say(self, role: str, why: str, fault: str = "", columns: Sequence[str] = ()) -> None:
        """Note ``why`` ``role`` does not hold, and the ``fault`` alone, where the sentence says more than that."""
        self._whys.setdefault(role, {})[why] = None
        text = fault or why
        self._faults.setdefault(role, {})[text] = Fault(text=text, columns=list(columns), made_again=text.endswith(f" {MADE_AGAIN}"))

    def _verb(self, one: str, many: str = "", *, plural: bool = False) -> str:
        verb = many if plural else one
        return _THEN[verb] if self._then else verb

    def _read_from(self, says: _Role, table: str) -> str:
        return f"{says.says} {self._verb('is', 'are', plural=says.plural or bool(says.many))} read from {table}"

    def _table(self, role: str, says: _Role, name: str) -> TableInfo | None:
        """The table ``name``, where a role may be read from it."""
        if (info := self._tables.get(name)) is None and (why := self._kept_out.get(name, f"{self._verb('is')} not in this dataset")) is not None:
            self._say(role, f"{self._read_from(says, name)}, which {why}", f"{name} {why}")
        return info

    def _held(self, role: str, says: _Role, names: Sequence[str], tables: Sequence[TableInfo], kind: Kind) -> list[str]:
        """The columns among ``names`` that one of ``tables`` has, and each that does as ``kind``."""
        gone = [name for name in dict.fromkeys(names) if all(info.column(name) is None for info in tables)]
        if gone:
            (begins, plural), lacked = says.of(gone), f"not in {_any_of(tables)}"
            fault = f"{_listed(gone)} {self._verb('is', 'are', plural=len(gone) > 1)} {lacked}"
            self._say(role, f"{begins} {self._verb('is', 'are', plural=plural)} {lacked}", fault, gone)
        held: list[str] = []
        for name in names:
            unread = next(((info, column) for info in tables if (column := info.column(name)) is not None and not kind.holds(column)), None)
            if unread is not None:
                info, column = unread
                (begins, plural), instead = says.of([f"{name} of {info.name}" if len(tables) > 1 else name]), kinds.unlike(column, kind)
                self._say(role, f"{begins} {self._verb('holds', 'hold', plural=plural)} {instead}", f"{name} {self._verb('holds')} {instead}", [name])
            elif name not in gone:
                held.append(name)
        return held

    def _shaped(self, role: str, says: _Role, info: TableInfo, needs: Mapping[str, Kind], of: str = "") -> bool:
        """Whether ``info`` has the columns ``needs``, each of its kind: ones a view reads it by that the role does not
        name."""
        read = self._read_from(says, info.name)
        if gone := [name for name in needs if info.column(name) is None]:
            lacks = f"{self._verb('has')} no {_columns(gone)}{of}"
            self._say(role, f"{read}, which {lacks}", f"{info.name} {lacks}")
        unread = [(column, kind) for name, kind in needs.items() if (column := info.column(name)) is not None and not kind.holds(column)]
        for column, kind in unread:
            holds = f"column {column.name}{of} {self._verb('holds')} {kinds.unlike(column, kind)}"
            self._say(role, f"{read}, whose {holds}", f"in {info.name}, the {holds}")
        return not gone and not unread

    def _of_items(self, role: str, says: _Role, info: TableInfo) -> bool:
        """Whether a row of ``info`` names its item."""
        return self._shaped(role, says, info, dict.fromkeys(self._declared.identity.key_fields, kinds.KEY), " (of the item key)")

    def _of_documents(self, role: str, says: _Role, info: TableInfo) -> bool:
        """Whether a row of ``info`` names its document."""
        return self._shaped(role, says, info, {self._declared.identity.doc_key: kinds.KEY}, " (the document key)")

    def _ranked(self, role: str, says: _Role, info: TableInfo, by: str) -> bool:
        """Whether Lance can rank the rows of ``info``: it answers the number it ranks by as the column ``by``, which one of
        the table's own under that name stands in the way of."""
        if info.column(by) is not None:
            own = f"{self._verb('has')} a column of its own called {by}, the name Lance gives what it ranks rows by"
            self._say(role, f"{self._read_from(says, info.name)}, which {own}", f"{info.name} {own}")
        return info.column(by) is None

    def _rests(self) -> bool:
        """Whether what every role rests on holds."""
        identity, search, document = self._declared.identity, self._declared.search, self._declared.document
        holds, keyed = True, list[TableInfo]()
        if search is not None:
            items = self._table("search", _Role(says="the items", plural=True), search.row_table)
            holds = (
                items is not None
                and self._held("search.key_fields", _Role(says="the item key"), identity.key_fields, [items], kinds.KEY) == identity.key_fields
            )
            if items is not None and identity.doc_key not in identity.key_fields:
                keyed.append(items)
        if document is not None:
            documents = self._table("document", _Role(says="the documents", plural=True), document.table)
            holds &= documents is not None and bool(self._held("document", _Role(says="the media"), [document.media_blob], [documents], kinds.MEDIA))
            keyed += [documents] if documents is not None else []
        # Each of them needs it: those that lack it are said together.
        keyed = [info for info in keyed if info.column(identity.doc_key) is None] or keyed
        role = "document" if search is None else "search.doc_key"
        return holds and (not keyed or bool(self._held(role, _Role(says="the document key"), [identity.doc_key], keyed, kinds.KEY)))

    def _document(self) -> tuple[DocumentBinding | None, TableInfo | None]:
        document = self._declared.document
        if document is None:
            return None, None
        info = self._tables[document.table]
        lost = self._lost(
            "document",
            {
                "mime": ("the media type", document.mime, kinds.TEXT),
                "thumbnail": ("the thumbnail", document.thumbnail, kinds.PICTURE),
                "thumbnail_mime": ("the media type of the thumbnail", document.thumbnail_mime, kinds.TEXT),
            },
            info,
        )
        if document.time_base is not None:
            terms = [document.time_base.num, document.time_base.den]
            if self._held("document.time_base", _Role(says="the frame or sample rate"), terms, [info], kinds.RATE_TERM) != terms:
                lost["time_base"] = None
        return document.model_copy(update=lost), info

    def _frames(self, capabilities: Mapping[str, str]) -> FrameBinding | None:
        """What stands beside each frame, where the frames themselves are read."""
        frames, target = self._declared.frames, capabilities.get("frames")
        if frames is not None and frames.thumbnail is not None and "frames" not in self._declared.capabilities:
            self._say("frames.thumbnail", f"the thumbnail of a frame is the column {frames.thumbnail}, and no frames are named")
        if frames is None or target is None:
            return None
        parts = {
            "thumbnail": ("the thumbnail of a frame", frames.thumbnail, kinds.PICTURE),
            "thumbnail_mime": ("the media type of a frame's thumbnail", frames.thumbnail_mime, kinds.TEXT),
        }
        return frames.model_copy(update=self._lost("frames", parts, self._tables[target.partition(".")[0]]))

    def _lost(self, role: str, parts: Mapping[str, tuple[str, str | None, Kind]], info: TableInfo) -> dict[str, None]:
        """Of ``parts``, each with what is said of it, the column named and its kind, those ``info`` does not hold."""
        return {
            part: None
            for part, (says, column, kind) in parts.items()
            if column is not None and not self._held(f"{role}.{part}", _Role(says=says), [column], [info], kind)
        }

    def _searches(self) -> list[Search]:
        """The first search, which lists the items, and each other of a name of its own whose rows name items."""
        fits: list[Search] = []
        for search in self._declared.searches:
            says = _Role(says=f'in the search "{search.name}", the rows', plural=True)
            if any(kept.name == search.name for kept in fits):
                self._say("search.other", f"two searches are called {search.name}, {_CHOSEN_BY_NAME}")
                continue
            if fits:
                info = self._table("search.other", says, search.row_table)
                if info is None or not self._of_items("search.other", says, info) or not self._of_documents("search.other", says, info):
                    continue
            fits.append(self._searched(search, self._tables[search.row_table], further=bool(fits)))
        return fits

    def _searched(self, search: Search, info: TableInfo, *, further: bool) -> Search:
        """``search`` as far as its rows, those of ``info``, can be found by words, ranked by vectors and filtered."""
        of, fts = f'in the search "{search.name}", ' if further else "", search.fts
        if fts is not None and not self._worded("search.other" if further else "search.fts", _Role(says=f"{of}the searched text"), fts, info):
            fts = None
        vectors = {mode: found for mode, binding in search.vectors.items() if (found := self._vectors(binding)) is not None}
        role, topic = "search.other" if further else "search.filterable", capability_tables.TOPIC_FILTER
        fields = [field for field in search.filterable if field != topic]
        held = self._held(role, _several(f"{of}the filter", f"{of}the filters"), fields, [info], kinds.COMPARED)
        if topic in search.filterable and self._topical(role, _Role(says=f"{of}the filter by topic"), info):
            held.append(topic)
        return search.model_copy(update={"fts": fts, "vectors": vectors, "filterable": [field for field in search.filterable if field in held]})

    def _worded(self, role: str, says: _Role, fts: FtsBinding, info: TableInfo) -> bool:
        """Whether the rows of ``info`` can be found by the words of what ``fts`` names."""
        table = self._table(role, says, fts.table)
        if table is not None and table.name != info.name:
            self._say(role, f"{self._read_from(says, table.name)}, and a search by words reads the table of the items, {info.name}")
            return False
        return table is not None and self._ranked(role, says, info, SCORE_COLUMN) and bool(self._held(role, says, [fts.column], [info], kinds.SEARCHED))

    def _topical(self, role: str, says: _Role, info: TableInfo) -> bool:
        """Whether the rows of ``info`` name their topics, layer by layer, for the one filter that is no column's name."""
        layers = capability_tables.topic_layer_columns([column.name for column in info.columns])
        if not layers:
            self._say(
                role, f"{says.says} reads the columns {_numbered(capability_tables.TOPIC_LAYER_PREFIX)}, and {info.name} {self._verb('has')} none of them"
            )
        # They are numbered from 0 with none skipped, so a gap is a layer whose topics no filter would find.
        prefix = capability_tables.TOPIC_LAYER_PREFIX
        gap = next((n for n, name in enumerate(layers) if int(name.removeprefix(prefix)) != n), None)
        if gap is not None:
            self._held(role, says, [f"{prefix}{gap}"], [info], kinds.TEXT)
            return False
        return bool(layers) and self._held(role, says, layers, [info], kinds.TEXT) == layers

    def _vectors(self, binding: VectorBinding) -> VectorBinding | None:
        role, says = f"vectors.{binding.table}.{binding.column}", _Role(says="the vectors", plural=True)
        info = self._table(role, says, binding.table)
        column = info.column(binding.column) if info is not None else None
        if column is not None and column.vector_dim not in (None, binding.dim):
            (begins, plural), instead = says.of([column.name]), f"vectors of {column.vector_dim} numbers, not of {binding.dim}"
            self._say(role, f"{begins} {self._verb('holds', 'hold', plural=plural)} {instead}", f"{column.name} {self._verb('holds')} {instead}")
            return None
        if info is None or not self._compared(role, says, info, binding.column):
            return None
        captions, says = binding.caption_source, _Role(says="the captions beside the vectors", plural=True)
        if captions is None or (self._ranked(role, says, info, SCORE_COLUMN) and self._held(role, says, [captions], [info], kinds.SEARCHED)):
            return binding
        return binding.model_copy(update={"caption_source": None})

    def _compared(self, role: str, says: _Role, info: TableInfo, column: str) -> bool:
        """Whether items are told apart by the vectors in ``column`` of ``info``."""
        held = bool(self._held(role, says, [column], [info], kinds.VECTOR))
        return held and self._of_items(role, says, info) and self._ranked(role, says, info, DISTANCE_COLUMN)

    def _time(self, rows: Sequence[TableInfo]) -> TimeBinding | None:
        time = self._declared.time
        if time is None or not rows:
            return time
        ends = [
            self._held("search.time", _Role(says=says), [column], rows, kinds.SECONDS) for says, column in (("the start", time.start), ("the end", time.end))
        ]
        return time if all(ends) else None

    def _display(self, rows: Sequence[TableInfo], documents: TableInfo | None) -> Display:
        """What an item is called and what is said beside it, by columns of its own row or of its document's."""
        display, of = self._declared.display, "search" if rows else "document"
        told = [*rows, *([documents] if documents is not None and documents not in rows else [])]
        if not told:
            return display
        title = self._held(f"{of}.title", _several("the title", "the titles"), display.title, told, kinds.SHOWN)
        details = self._held(f"{of}.metadata", _several("the detail", "the details"), [detail.field for detail in display.metadata], told, kinds.SHOWN)
        body, caption = display.body, display.caption
        if rows and body is not None and not self._held("search.body", _Role(says="the body text"), [body], rows, kinds.SINGLE):
            body = None
        if rows and caption is not None and not self._captioned(caption, rows):
            caption = None
        return Display(title=title, body=body, caption=caption, metadata=[detail for detail in display.metadata if detail.field in details])

    def _captioned(self, caption: str, rows: Sequence[TableInfo]) -> bool:
        """Whether an item is answered with its ``caption``: its row's, or its frame's, which a search and the atlas add under
        that name to a row that holds none."""
        of_a_frame = "captions" in self._declared.capabilities or any(v.caption_source for s in self._declared.searches for v in s.vectors.values())
        if of_a_frame and all(info.column(caption) is None for info in rows):
            return True
        return bool(self._held("search.caption", _Role(says="the caption"), [caption], rows, kinds.SHOWN))

    def _atlas(self) -> list[AtlasSpace]:
        """Each atlas its table places the points of. What is wrong with the items' own is said at its x, y and cluster,
        and of any other at the atlas."""
        placed, fits = place_of(self._declared), list[AtlasSpace]()
        for space in self._declared.atlas:
            role, own = f"atlas.{space.name}", space is placed
            the = f'the atlas "{space.name}"' if len(self._declared.atlas) > 1 else "the atlas"
            if any(kept.name == space.name for kept in fits):
                self._say(role, f"two atlases are called {space.name}, {_CHOSEN_BY_NAME}")
                continue
            place, says = "search.atlas_x" if own else role, _Role(says=the)
            info = self._table(place, says, space.table)
            # A point names its document, which its label and its picture are found by.
            if info is None or not self._of_documents(place, says, info):
                continue

            parts = [("x", space.x, kinds.PLACE), ("y", space.y, kinds.PLACE), ("cluster", space.cluster, kinds.GROUP)]
            x, y, groups = (
                self._point(f"search.atlas_{part}" if own else role, f"the {part} column of {the}", column, info, kind) for part, column, kind in parts
            )
            channels = self._colours(role, the, space, info)
            if x and y:
                topics = self._topics(role, the, space, channels, info)
                fits.append(space.model_copy(update={"cluster": next(iter(groups), None), "channels": channels, "topics": topics}))
        return fits

    def _point(self, role: str, says: str, column: str | None, info: TableInfo, kind: Kind) -> list[str]:
        """The ``column`` that says one thing of each point, where it holds."""
        return self._held(role, _Role(says=says, naming=_Naming.OF_A_COLUMN), [column] if column is not None else [], [info], kind)

    def _role_of_topics(self, at: str, space: AtlasSpace) -> str:
        """Where what is wrong with a topic of ``space`` is said: ``at`` the atlas, for one that is not of the items."""
        search = self._declared.search
        return "search.atlas_topics" if search is not None and space.table == search.row_table else at

    def _topics(self, at: str, the: str, space: AtlasSpace, channels: Sequence[AtlasChannel], info: TableInfo) -> list[str]:
        """The topics of ``space`` that are ones: a channel of it whose column holds text. Of numbers, it stays a colour."""
        role, fits = self._role_of_topics(at, space), list[str]()
        for name in dict.fromkeys(space.topics):
            if all(channel.name != name for channel in space.channels):
                self._say(role, f'the topic "{name}" of {the} {self._verb("is")} none of its colours')
            column = next((c.source([column.name for column in info.columns]) for c in channels if c.name == name), None)
            if column is not None and self._held(role, _Role(says=f'the topic "{name}" of {the}'), [column], [info], kinds.TEXT):
                fits.append(name)
        return fits

    def _colours(self, at: str, the: str, space: AtlasSpace, info: TableInfo) -> list[AtlasChannel]:
        fits: list[AtlasChannel] = []
        for channel in space.channels:
            topic = channel.name in space.topics
            says = f'the {"topic" if topic else "colour"} "{channel.name}" of {the}'
            role = self._role_of_topics(at, space) if topic else at
            column = channel.column or channel.source([column.name for column in info.columns])
            if any(kept.name == channel.name for kept in fits):
                self._say(role, f"two colours of {the} are called {channel.name}, {_CHOSEN_BY_NAME}")
            elif column is None:
                layers = _numbered(channel.broadest_prefix or "")
                self._say(role, f"{says} reads the columns {layers}, and {info.name} {self._verb('has')} none of them")
            elif self._held(role, _Role(says=says), [column], [info], kinds.SINGLE):
                fits.append(channel)
        return fits

    def _sampling(self) -> SamplingBinding | None:
        sampling = self._declared.sampling
        if sampling is None:
            return None
        scores, embeddings = sampling.scores, sampling.embeddings
        if scores is not None:
            says = _Role(says="the model's confidence")
            info = self._table("scores", says, scores.table)
            held = info is not None and self._held("scores", says, [scores.column], [info], kinds.CONFIDENCE) and self._of_items("scores", says, info)
            scores = scores if held else None
        if embeddings is not None:
            says = _Role(says="the vectors items are compared by", plural=True, by="items are compared by")
            info = self._table("embeddings", says, embeddings.table)
            embeddings = embeddings if info is not None and self._compared("embeddings", says, info, embeddings.column) else None
        return SamplingBinding(scores=scores, embeddings=embeddings)

    def _capability(self, name: str, target: str, rows: Sequence[TableInfo]) -> bool:
        table, _, column = target.partition(".")
        view = _VIEWS.get(name)
        if view is None:
            # No view reads it, so nothing a person sees is lost with it.
            info = self._tables.get(table)
            return info is not None and (not column or info.column(column) is not None)
        info = self._table(view.role, view.says, table)
        if info is None:
            return False
        if name == "alignments" and info not in rows:
            self._say(
                view.role, f"{self._read_from(view.says, table)}, and only the table of the items, {_listed([row.name for row in rows])}, is asked for them"
            )
            return False
        named = [column or view.column] if view.named is not None else []
        if named == [""]:
            self._say(view.role, f"{self._read_from(view.says, table)}, and from which of its columns is not said")
            return False
        held = self._held(view.role, view.says, named, [info], view.named or kinds.ANY) == named
        return self._shaped(view.role, view.says, info, view.needs) and (not view.of_items or self._of_items(view.role, view.says, info)) and held

    def _graph(self) -> GraphBinding | None:
        graph = self._declared.graph
        if graph is None or graph.tables() != [table for table in graph.tables() if self._table("graph", _Role(says="a part of the graph"), table) is not None]:
            return None
        for node in graph.nodes:
            named = [("key", node.key, kinds.KEY), ("name", node.name, kinds.KEY), ("type", node.type, kinds.TEXT), ("rank", node.rank, kinds.WHOLE)]
            if (says := node.passage) is not None:
                named += [("document", says.document, kinds.KEY), ("text", says.text, kinds.TEXT), ("title", says.title, kinds.TEXT)]
                named += [("start", says.start, kinds.NUMBER), ("end", says.end, kinds.NUMBER)]
            for what, column, kind in named:
                self._held("graph", _Role(says=f"the {what} of {node.label}"), [column] if column is not None else [], [self._tables[node.table]], kind)
        # The engine compares node types, and relationship types, without their case.
        for label in _twice(node.label.lower() for node in graph.nodes):
            self._say("graph", f"two node types are called {label}")
        if all(node.passage is not None for node in graph.nodes):
            self._say("graph", "every node type is a passage, so nothing of the graph is drawn")
        for kind, source, target in _twice((r.type.lower(), r.source.lower(), r.target.lower()) for r in graph.relationships):
            self._say("graph", f"two relationships from {source} to {target} are called {kind}")
        for relationship in graph.relationships:
            self._related(relationship, {node.label: node for node in graph.nodes})
        return None if "graph" in self._whys else graph

    def _related(self, relationship: GraphRelationships, nodes: Mapping[str, GraphNodes]) -> None:
        """Note what keeps ``relationship`` from joining the ``nodes`` it names."""
        r, info = relationship, self._tables[relationship.table]
        for what, column in (("kind", r.kind), ("description", r.description)):
            self._held("graph", _Role(says=f"the {what} of {r.type}"), [column] if column is not None else [], [info], kinds.TEXT)
        for label, column in ((r.source, r.source_key), (r.target, r.target_key)):
            node, says = nodes.get(label), f"{r.type} names its {label} by"
            if node is None:
                self._say("graph", f"{r.type} joins {label}, which is no node type of the graph")
                continue
            self._held("graph", _Role(says=says, by=says), [column], [info], kinds.ANY)
            key, end = self._tables[node.table].column(node.key), info.column(column)
            if key is not None and end is not None and _text_or_type(end) != _text_or_type(key):
                self._say("graph", f"{says} the column {column}, which is {_text_or_type(end)} where the key of {label}, {node.key}, is {_text_or_type(key)}")


def _numbered(prefix: str) -> str:
    return f"{prefix}0, {prefix}1 and so on"


def _twice[Name: Hashable](names: Iterable[Name]) -> list[Name]:
    """The names given more than once."""
    return [name for name, times in Counter(names).items() if times > 1]
