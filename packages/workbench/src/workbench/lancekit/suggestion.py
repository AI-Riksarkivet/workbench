"""A suggested descriptor for a dataset: each role a descriptor declares, with whether Lance states it, one candidate fits
it, or a person is asked, and which rule said so.

Built from the profile `workbench.lancekit.introspect` reads of each table the caller could open, and from bounded samples
of a few columns whose values tell what they hold (:func:`sampled_columns` names them and how many rows of each; the
door reads them): each media type column paired with a blob, and each text or JSON column of a table whose rows could be
the items, read for word alignments. One rule holds for every role whose answer is one value: it is filled in only where
exactly one candidate fits (:func:`pick`). Two candidates are a choice a person makes, never a guess applied. A role a
person answers by picking several (a row's key, the details shown, the filter columns) is asked from its candidates,
filled in only where Lance states it. What Lance itself states (a full-text index and its language, an unenforced primary
key, a vector's dimension and metric) is ``stated`` and never asked. A dataset the deployment's file describes is answered
from it (:func:`from_declared`), every role stated by it. One its writer stamped is suggested with the stamp's roles
filled in, each for a person to keep or change (:func:`from_stamp`, ADR 0048); any other is suggested from its tables
alone. One a person described carries their answers beside it.

Pure: no table is opened here, so each rule is testable on profiles alone. A person's answers and the values filled in
build a `Declared` in `workbench.lancekit.declaring`, never in a browser.
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Mapping, Sequence
from enum import StrEnum

from pydantic import BaseModel, Field

from workbench.lancekit import capability_tables, graph_contract
from workbench.lancekit import column_kinds as kinds
from workbench.lancekit.column_kinds import Kind
from workbench.lancekit.descriptor import (
    ATLAS_X,
    Declared,
    DeclaredBy,
    FrameBinding,
    FtsBinding,
    GraphBinding,
    GraphNodes,
    GraphPassage,
    GraphRelationships,
    MediaKind,
    MetadataField,
    TimeBaseColumns,
    TimeBinding,
    place_of,
)
from workbench.lancekit.introspect import DISTANCE_COLUMN, SCORE_COLUMN, ColumnInfo, TableInfo


#: How many rows of a media type column are read to tell which kind of media its blob holds.
MIME_SAMPLE_ROWS = 64
#: How many rows of a text column are read to tell whether it holds word alignments: a cell may be a whole transcript's.
ALIGNMENT_SAMPLE_ROWS = 4
#: The most columns one suggestion samples: a read per column, so the reads a suggestion makes are bounded.
COLUMNS_SAMPLED = 32

_FILTER_INDEXES = frozenset({"BTree", "Bitmap"})
_MEDIA_KINDS: tuple[MediaKind, ...] = ("image", "audio", "video")

#: A column named as a row's own key, or a key it shares with another table.
_IDENTIFIER = re.compile(r"(^|_)id$")
#: A picture named as another one's thumbnail.
_THUMBNAIL = re.compile(r"thumb")
#: A column named as a media type column: ``mime`` itself, or ``<anything>_mime``.
_MIME_NAME = re.compile(r"(^|_)mime$")
#: The start of a span, before or after a stem (``start``, ``start_s``, ``t_start``); its end is named alike.
_START = re.compile(r"^(?P<head>.*?)(?P<word>start|begin)(?P<tail>.*)$")
#: The x of a point, alone or after a stem its y shares (``x`` and ``y``, ``plan_x`` and ``plan_y``).
_POINT_X = re.compile(r"^(?P<stem>(.+_)?)x$")
#: A column a writer stored a model's confidence in.
_SCORE = re.compile(r"(^|_)(score|confidence)$")
#: The numerator of a time base, its denominator named alike (``frame_num`` and ``frame_den``, ``rate_numerator`` and
#: ``rate_denominator``).
_TIME_BASE_NUM = re.compile(r"^(?P<stem>.*?)(?P<word>num|numerator)$")
_TIME_BASE_DEN = {"num": "den", "numerator": "denominator"}


class Reason(StrEnum):
    """The rule that gave a role its candidates; the role's state says how many fit."""

    #: The dataset's own descriptor (the deployment's file, the pipeline's stamp) names it.
    DESCRIPTOR = "descriptor"
    FULL_TEXT_INDEX = "full-text-index"
    FILTER_INDEX = "filter-index"
    #: The row table's plain text, whole-number and true-or-false columns, and the topic filter where it has topic layers.
    FILTER_COLUMNS = "filter-columns"
    PRIMARY_KEY = "primary-key"
    #: A blob column outside a frames table, its thumbnails aside.
    BLOB_COLUMN = "blob-column"
    #: A media type column named after its blob (``media_blob`` → ``media_mime``).
    MIME_COLUMN_NAME = "mime-column-name"
    #: The one media type column (``mime`` or ``<anything>_mime``) beside the one blob no column is named after, filled in
    #: only where a sample of it names an image, audio or video type.
    MIME_COLUMN_BESIDE = "mime-column-beside"
    #: The kinds of media a sample of that column's values names.
    MIME_SAMPLE = "mime-sample"
    #: No sample to read: every kind is offered.
    NO_MIME_SAMPLE = "no-mime-sample"
    THUMBNAIL_NAME = "thumbnail-name"
    #: A blob beside the frames contract's index column, its thumbnail aside.
    FRAME_INDEX_COLUMN = "frame-index-column"
    #: Tables searchable by a full-text index, else by a vector index, else every table.
    FULL_TEXT_TABLES = "full-text-tables"
    VECTOR_TABLES = "vector-tables"
    EVERY_TABLE = "every-table"
    #: Columns named as ids; none named, every text and whole-number column, which is what a key is.
    ID_COLUMN_NAME = "id-column-name"
    KEY_COLUMNS = "key-columns"
    #: An id column named alike in the row table and the document table.
    SHARED_ID_COLUMN = "shared-id-column"
    #: Two number columns named as a span's start and end.
    START_END_NAMES = "start-end-names"
    #: The full-text indexed column of the row table.
    FULL_TEXT_COLUMN = "full-text-column"
    #: The table's plain text columns, where no one of them is the text searched: which is read as an item is a person's
    #: to say.
    WRITTEN_COLUMNS = "written-columns"
    #: The table's text columns: no table says which one names a row (or a document), or what it is about, so a person always
    #: picks it.
    TEXT_COLUMNS = "text-columns"
    #: The table's columns whose values are written on one line: which are shown beside a row (or a document) is a
    #: person's to say.
    DETAIL_COLUMNS = "detail-columns"
    #: A sample of the column's values reads as timed segments, each with its words.
    ALIGNMENT_SAMPLE = "alignment-sample"
    #: A table holding the speaker turns' columns, of the types the speakers' timeline reads.
    TURN_COLUMNS = "turn-columns"
    #: A JSON column beside a topic tree's layer and chunk counts.
    TOPIC_TREE_COLUMNS = "topic-tree-columns"
    #: An entities, chunks, mentions and relationships table of one prefix, each with the columns a published graph has.
    GRAPH_TABLES = "graph-tables"
    #: Tables with a key of their own, and columns of others named after them that could name their rows.
    KEYS_NAMED = "keys-named"
    #: LanceDB's ``embedding_functions`` key names the column a vector embeds.
    EMBEDDING_FUNCTIONS_HINT = "embedding-functions-hint"
    VECTOR_COLUMNS = "vector-columns"
    SCORE_COLUMN_NAME = "score-column-name"
    #: What made a column (a model): no table states it.
    ONLY_A_PERSON_KNOWS = "only-a-person-knows"
    #: The one candidate's table holds several key columns: its rows may be parts of a document, not documents.
    SEVERAL_KEY_COLUMNS = "several-key-columns"
    #: The one candidate's values do not read as media types (``type/subtype``), or a thumbnail's as an image's.
    NOT_MEDIA_TYPES = "not-media-types"
    NOT_AN_IMAGE = "not-an-image"
    #: Two integer columns named as a span: offsets, frames or milliseconds as likely as seconds.
    INTEGER_SPAN = "integer-span"
    #: A shared key whose name points at no document table and is not the document table's own key.
    UNRELATED_KEY = "unrelated-key"
    #: Two int32 columns named as a time base's numerator and denominator (``frame_num`` and ``frame_den``).
    TIME_BASE_NAMES = "time-base-names"
    #: No two int32 columns are named so: any two may hold it, which is a person's to say.
    INT32_PAIRS = "int32-pairs"
    #: The one pair of number columns named as a point's x and y, and the one whole-number column named as their cluster.
    POINT_NAMES = "point-names"
    CLUSTER_NAME = "cluster-name"
    #: No one pair, or no one column, is named so: any two numbers may place a row, and any whole number group them.
    NUMBER_COLUMNS = "number-columns"
    WHOLE_NUMBER_COLUMNS = "whole-number-columns"
    #: Why a role is absent though its index or its vectors are there: the table has a column of its own by the name Lance
    #: answers what it ranks rows by as (`workbench.lancekit.introspect.SCORE_COLUMN`, ``DISTANCE_COLUMN``).
    OWN_SCORE_COLUMN = "own-score-column"
    OWN_DISTANCE_COLUMN = "own-distance-column"


class ChoiceState(StrEnum):
    """Where a role's answer comes from."""

    #: Lance states it, or the dataset's own descriptor does: shown, never asked.
    STATED = "stated"
    #: Exactly one candidate fits: filled in for a person to confirm.
    SUGGESTED = "suggested"
    #: More than one candidate fits, or only a person knows: a person answers, from the candidates when there are any.
    ASKED = "asked"
    #: Nothing in the dataset fits: the role is left out unless a person names one.
    ABSENT = "absent"


class Origin(StrEnum):
    """Who states a stated role."""

    LANCE = "lance"
    #: The dataset's descriptor: its writer's stamp, or the deployment's descriptor file.
    DESCRIPTOR = "descriptor"


class Choice[T](BaseModel):
    """One role: its state, the value filled in (stated or suggested), the candidates a person picks from, and the rule
    that gave them, or that leaves an absent role out where something of it is there."""

    state: ChoiceState
    value: T | None = None
    candidates: list[T] = Field(default_factory=list)
    stated_by: Origin | None = None
    reason: Reason | None = None


class ListChoice[T](BaseModel):
    """A role whose value is a list of columns (or of what names one), picked from the columns listed as candidates."""

    state: ChoiceState
    value: list[T] | None = None
    candidates: list[str] = Field(default_factory=list)
    stated_by: Origin | None = None
    reason: Reason | None = None


class DocumentOption(BaseModel):
    """A blob column a document's media could be read from, and the roles that follow from it."""

    table: str
    media_blob: str
    mime: Choice[str]
    #: Read from a sample of ``mime``'s values: the one kind of media they name.
    kind: Choice[MediaKind]
    thumbnail: Choice[str]
    thumbnail_mime: Choice[str]
    #: The two int32 columns of ``table`` that hold each document's time base, the length of one frame or one sample in
    #: seconds (`workbench.lancekit.descriptor.TimeBaseColumns`): what a label's time on a recording or a film counts in.
    time_base: Choice[TimeBaseColumns]
    #: What names a document, and the details shown beside it, in the documents' list: columns of ``table``.
    title: ListChoice[str]
    metadata: ListChoice[MetadataField]


class FrameOption(BaseModel):
    """A blob column the items' frames could be read from, and the thumbnail beside it."""

    table: str
    picture: str
    thumbnail: Choice[str]
    thumbnail_mime: Choice[str]


class SearchOption(BaseModel):
    """A table whose rows could be the dataset's items, and the roles that follow from it."""

    row_table: str
    fts: Choice[FtsBinding]
    filterable: ListChoice[str]
    key_fields: ListChoice[str]
    #: The key the row table shares with the document table: how a row names its document.
    doc_key: Choice[str]
    time: Choice[TimeBinding]
    body: Choice[str]
    title: ListChoice[str]
    #: The line shown under a row's title, when it has one.
    caption: Choice[str]
    metadata: ListChoice[MetadataField]
    #: The column of the row table holding each row's word alignments, as the ``alignments`` capability names it.
    alignments: Choice[str]
    #: The atlas of the table's own rows: the number columns that place each, and the whole-number column its points are
    #: grouped by. One told by its three columns' names is a :class:`AtlasOption` instead.
    atlas_x: Choice[str]
    atlas_y: Choice[str]
    atlas_cluster: Choice[str]
    #: The text columns that say what a row's point is about, the broadest first, on every atlas of the table's own rows.
    atlas_topics: ListChoice[str]


class AtlasOption(BaseModel):
    """An atlas kept or left out whole: one told by its columns' names (an x, a y and a cluster sharing one stem), or one
    a descriptor draws from another table than the items'."""

    name: str
    table: str
    x: str
    y: str
    cluster: str | None = None


class VectorFacts(BaseModel):
    """A vector column: what Lance states of it, and what only its writer or a person knows."""

    table: str
    column: str
    dim: int
    #: The metric its vector index ranks by, when it has one.
    metric: str | None = None
    #: The column its vectors embed: LanceDB's ``embedding_functions`` key read as a hint, never as a fact.
    source: Choice[str]
    #: The model that made its vectors: only its writer knows.
    model: Choice[str]


class ScoreOption(BaseModel):
    """A number column a model's confidence in each row could be in, and the model, which only its writer knows."""

    table: str
    column: str
    model: Choice[str]


#: A person's answer to one choice: a column or a candidate's key, a list of columns, the metadata fields with their
#: labels, the graph as they state it, or null to leave a suggested role out. :data:`Answers` keys each by its choice's path
#: (`workbench.lancekit.declaring`).
type AnswerValue = str | list[str] | list[MetadataField] | GraphBinding | None
type Answers = dict[str, AnswerValue]


class DescriptorSuggestion(BaseModel):
    """A dataset's descriptor as far as its tables tell it, each role with where its answer comes from."""

    dataset: str
    #: Who declared the descriptor that applies, if anyone: git's file (every role stated by it), the writer's stamp (its
    #: roles filled in), or a person (their answers are `answers`, over the stamp's roles where there is a stamp).
    declared_by: DeclaredBy | None = None
    document: Choice[DocumentOption]
    search: Choice[SearchOption]
    atlas: list[AtlasOption]
    #: The per-chunk frames, which the ``frames`` capability names as ``<table>.<picture>``.
    frames: Choice[FrameOption]
    #: The speaker turns, as the ``diarization`` capability names them (a table).
    diarization: Choice[str]
    #: The topic tree, as the ``topics`` capability names it (``<table>.<hierarchy column>``).
    topics: Choice[str]
    #: The tables a graph is drawn from. A person may state one no candidate is.
    graph: Choice[GraphBinding]
    vectors: list[VectorFacts]
    #: The vectors rows are compared in for sampling, as ``<table>.<column>``.
    embeddings: Choice[str]
    scores: Choice[ScoreOption]
    #: The answers of the person who described the dataset, when one did.
    answers: Answers | None = None


def pick[T](candidates: Sequence[T], reason: Reason, *, stated_by: Origin | None = None) -> Choice[T]:
    """The one rule: a role is filled in only where exactly one candidate fits.

    None leaves it absent, one fills it (stated when ``stated_by`` states it, else suggested), and two or more are asked.
    """
    if not candidates:
        return Choice(state=ChoiceState.ABSENT)
    if len(candidates) == 1:
        state = ChoiceState.STATED if stated_by else ChoiceState.SUGGESTED
        return Choice(state=state, value=candidates[0], stated_by=stated_by, reason=reason)
    return Choice(state=ChoiceState.ASKED, candidates=list(candidates), reason=reason)


def _unless[T](choice: Choice[T], plausible: bool, reason: Reason) -> Choice[T]:
    """A suggested choice whose one candidate a type or structure check doubts: asked, the candidate offered."""
    if choice.state is not ChoiceState.SUGGESTED or plausible or choice.value is None:
        return choice
    return Choice(state=ChoiceState.ASKED, candidates=[choice.value], reason=reason)


def _asked[T](candidates: Sequence[T], reason: Reason) -> Choice[T]:
    """A role a person answers, whatever the dataset holds."""
    return Choice(state=ChoiceState.ASKED, candidates=list(candidates), reason=reason)


def _asked_list[T](candidates: Sequence[str], reason: Reason) -> ListChoice[T]:
    """A role a person answers by picking several columns; nothing to pick from leaves it absent."""
    if not candidates:
        return ListChoice(state=ChoiceState.ABSENT)
    return ListChoice(state=ChoiceState.ASKED, candidates=list(candidates), reason=reason)


def _stated_list[T](values: Sequence[T], reason: Reason, *, stated_by: Origin) -> ListChoice[T]:
    """Columns the table (or the descriptor) states; none stated leaves the role absent."""
    if not values:
        return ListChoice(state=ChoiceState.ABSENT)
    return ListChoice(state=ChoiceState.STATED, value=list(values), stated_by=stated_by, reason=reason)


def _shaped(info: TableInfo | None, columns: Mapping[str, Kind]) -> bool:
    """Whether a table holds every column of a capability's contract, each of the kind its door reads."""
    return info is not None and all((column := info.column(name)) is not None and kind.holds(column) for name, kind in columns.items())


def _named_mime(blob: str, texts: set[str]) -> str | None:
    """The text column named after a blob (``media_blob`` → ``media_mime``, ``thumbnail`` → ``thumbnail_mime``)."""
    return next((name for name in (f"{blob.removesuffix('_blob')}_mime", f"{blob}_mime") if name in texts), None)


def _named_thumbnails(info: TableInfo) -> list[str]:
    """A table's columns of pictures, blobs or plain bytes, named as thumbnails."""
    return [c.name for c in info.columns if kinds.PICTURE.holds(c) and _THUMBNAIL.search(c.name.lower())]


def _mime_pairs(info: TableInfo) -> dict[str, str]:
    """Each picture of a table (a blob, or bytes named as a thumbnail) and the media type column paired with it: the text
    column named after it, else, for the one blob no column is named after, the one media type column (``mime`` or
    ``<anything>_mime``) no other picture is paired with."""
    texts = {c.name for c in info.columns if c.text}
    blobs = [c.name for c in info.columns if c.is_blob]
    pictures = [*blobs, *(name for name in _named_thumbnails(info) if name not in blobs)]
    pairs = {picture: named for picture in pictures if (named := _named_mime(picture, texts)) is not None}
    unpaired = [blob for blob in blobs if blob not in pairs]
    loose = [name for name in sorted(texts) if _MIME_NAME.search(name.lower()) and name not in pairs.values()]
    if len(unpaired) == 1 and len(loose) == 1:
        pairs[unpaired[0]] = loose[0]
    return pairs


def _frame_tables(tables: Mapping[str, TableInfo]) -> set[str]:
    """Tables holding a picture per frame of a chunk: a blob beside the frames contract's index column."""
    numbered = {capability_tables.FRAME_INDEX: kinds.NUMBER}
    return {name for name, info in tables.items() if _shaped(info, numbered) and any(c.is_blob for c in info.columns)}


def _thumbnail(info: TableInfo, columns: Sequence[str], samples: Mapping[tuple[str, str], Sequence[str]]) -> tuple[Choice[str], Choice[str]]:
    """The thumbnail among ``columns``, those of ``info`` named as one, and the media type column named after it: neither
    filled in where a sample of the types names something else."""
    thumbnail = pick(columns, Reason.THUMBNAIL_NAME)
    mime = _mime_pairs(info).get(thumbnail.value) if thumbnail.value else None
    sample = samples.get((info.name, mime)) if mime else None
    return (
        _unless(thumbnail, not sample or any(v.startswith("image/") for v in sample), Reason.NOT_AN_IMAGE),
        _unless(pick([mime] if mime else [], Reason.MIME_COLUMN_NAME), _media_types(sample), Reason.NOT_MEDIA_TYPES),
    )


def _frames(tables: Mapping[str, TableInfo], samples: Mapping[tuple[str, str], Sequence[str]]) -> list[FrameOption]:
    """The columns the frames' pictures could be in: the blobs of each frames table, told from their thumbnails by name,
    unless that would leave none."""
    options: list[FrameOption] = []
    for name in sorted(_frame_tables(tables)):
        info = tables[name]
        blobs, named = [c.name for c in info.columns if c.is_blob], _named_thumbnails(info)
        pictures = [blob for blob in blobs if blob not in named] or blobs
        thumbnail, mime = _thumbnail(info, [column for column in named if column not in pictures], samples)
        options += [FrameOption(table=name, picture=picture, thumbnail=thumbnail, thumbnail_mime=mime) for picture in pictures]
    return options


def _full_text_columns(info: TableInfo) -> list[str]:
    """The columns a full-text index finds by the words a person types."""
    indexed = {i.columns[0] for i in info.indexes if i.index_type == "Inverted" and len(i.columns) == 1}
    return [c.name for c in info.columns if c.name in indexed and kinds.SEARCHED.holds(c)]


def _alignment_candidates(info: TableInfo) -> list[str]:
    """The columns of a table that could hold word alignments: text or JSON, and no key, media type or full-text column."""
    claimed = {*_identifiers(info), *_mime_pairs(info).values(), *_full_text_columns(info)}
    return [c.name for c in info.columns if kinds.JSON.holds(c) and c.name not in claimed]


def sampled_columns(tables: Mapping[str, TableInfo]) -> list[tuple[str, str, int]]:
    """The (table, column, rows) a suggestion reads a sample of: each media type column paired with a blob, then each
    column of a table whose rows could be the items that might hold word alignments, at most :data:`COLUMNS_SAMPLED`, in
    table and column order."""
    mimes = [(name, mime, MIME_SAMPLE_ROWS) for name, info in sorted(tables.items()) for mime in _mime_pairs(info).values()]
    rows, _ = _row_tables(tables)
    texts = [(name, column, ALIGNMENT_SAMPLE_ROWS) for name in rows for column in _alignment_candidates(tables[name])]
    return [*mimes, *texts][:COLUMNS_SAMPLED]


def _media_types(sample: Sequence[str] | None) -> bool:
    """Whether a sample reads as media types: nothing sampled is no evidence against it."""
    return not sample or any("/" in value for value in sample)


def _names_a_kind(sample: Sequence[str] | None) -> bool:
    """Whether a sample names an image, audio or video type: the evidence a column paired by where it stands (not by its
    name) holds its blob's media type, rather than some other type, such as a source document's."""
    return any(value.split("/", 1)[0] in _MEDIA_KINDS for value in sample or ())


def _number(value: object) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool)


def _alignments(sample: Sequence[str] | None) -> bool:
    """Whether a sample reads as word alignments: each value a JSON list of segments, each with a numeric start and end
    and its list of words, and at least one segment among them. Nothing sampled is no evidence for it."""
    segments: list[object] = []
    for raw in sample or ():
        try:
            value = json.loads(raw)
        except ValueError:
            return False
        if not isinstance(value, list):
            return False
        segments.extend(value)
    return bool(segments) and all(
        isinstance(s, dict) and _number(s.get("start")) and _number(s.get("end")) and isinstance(s.get("words"), list) for s in segments
    )


def _one_row_per_document(info: TableInfo) -> bool:
    """Whether a table's rows look like documents rather than their parts: one key column at most."""
    return len(info.primary_key) == 1 if info.primary_key else len(_identifiers(info)) <= 1


def _kind(sample: Sequence[str] | None) -> Choice[MediaKind]:
    """The kind of media a sample of media types names; asked from every kind when there is no sample to read."""
    types = {value.split("/", 1)[0] for value in sample or ()}
    named = [kind for kind in _MEDIA_KINDS if kind in types]
    return pick(named, Reason.MIME_SAMPLE) if named else _asked(_MEDIA_KINDS, Reason.NO_MIME_SAMPLE)


def _labels(info: TableInfo, aside: set[str]) -> list[str]:
    """A table's text columns that could name a row: no key or media type column, and none in ``aside``."""
    claimed = {*_identifiers(info), *_mime_pairs(info).values(), *aside}
    return [c.name for c in info.columns if c.text and c.name not in claimed]


def _details(info: TableInfo, aside: set[str]) -> list[str]:
    """A table's columns that could be shown beside a row, each value on one line: no key or media type column, and none
    in ``aside``."""
    claimed = {*_identifiers(info), *_mime_pairs(info).values(), *aside}
    return [c.name for c in info.columns if kinds.ON_ONE_LINE.holds(c) and c.name not in claimed]


def _documents(tables: Mapping[str, TableInfo], samples: Mapping[tuple[str, str], Sequence[str]]) -> list[DocumentOption]:
    frames = _frame_tables(tables)
    options: list[DocumentOption] = []
    for name, info in sorted(tables.items()):
        if name in frames:
            continue
        blobs = [c.name for c in info.columns if c.is_blob]
        mimes = _mime_pairs(info)
        texts = {c.name for c in info.columns if c.text}
        thumbnails = [b for b in blobs if _THUMBNAIL.search(b.lower())] if len(blobs) > 1 else []
        thumbnail, thumbnail_mime = _thumbnail(info, thumbnails, samples)
        time_base = _time_bases(info)
        # A time base's two columns, where they are named as one, are not a detail a person reads beside a document.
        rate = {time_base.value.num, time_base.value.den} if time_base.value is not None else set()
        for blob in (b for b in blobs if b not in thumbnails):
            mime = mimes.get(blob)
            sample = samples.get((name, mime)) if mime else None
            by_name = mime is not None and mime == _named_mime(blob, texts)
            plausible = _media_types(sample) if by_name else _names_a_kind(sample)
            options.append(
                DocumentOption(
                    table=name,
                    media_blob=blob,
                    mime=_unless(
                        pick([mime] if mime else [], Reason.MIME_COLUMN_NAME if by_name else Reason.MIME_COLUMN_BESIDE), plausible, Reason.NOT_MEDIA_TYPES
                    ),
                    kind=_kind(sample),
                    thumbnail=thumbnail,
                    thumbnail_mime=thumbnail_mime,
                    time_base=time_base,
                    # No table says which column names a document: even one text column may be its body, so it is asked.
                    title=_asked_list(_labels(info, set()), Reason.TEXT_COLUMNS),
                    metadata=_asked_list(_details(info, rate), Reason.DETAIL_COLUMNS),
                )
            )
    return options


def _identifiers(info: TableInfo) -> list[str]:
    return [c.name for c in info.columns if kinds.KEY.holds(c) and _IDENTIFIER.search(c.name.lower())]


def _time_bases(info: TableInfo) -> Choice[TimeBaseColumns]:
    """The int32 column pairs of a documents table that could hold its time base: the pairs named as a numerator and a
    denominator where there are any, else every ordered pair of its int32 columns, asked; none where it holds fewer than
    two, which its writer must add before a label on it can be timed."""
    int32 = [c.name for c in info.columns if c.arrow_type == "int32"]
    named = [
        TimeBaseColumns(num=name, den=f"{m['stem']}{_TIME_BASE_DEN[m['word']]}")
        for name in int32
        if (m := _TIME_BASE_NUM.match(name)) and f"{m['stem']}{_TIME_BASE_DEN[m['word']]}" in int32
    ]
    if named:
        return pick(named, Reason.TIME_BASE_NAMES)
    if len(int32) < 2:
        return Choice(state=ChoiceState.ABSENT)
    return _asked([TimeBaseColumns(num=num, den=den) for num in int32 for den in int32 if num != den], Reason.INT32_PAIRS)


def _spans(info: TableInfo) -> Choice[TimeBinding]:
    """A start and end pair: filled in only when both are floating point, as seconds are; an integer pair is asked."""
    types = {c.name: c.arrow_type for c in info.columns if kinds.SECONDS.holds(c)}
    spans: list[TimeBinding] = []
    for start in sorted(types):
        found = _START.match(start.lower())
        if found is None:
            continue
        end = next((n for n in types if n.lower() == f"{found['head']}end{found['tail']}"), None)
        if end is not None:
            spans.append(TimeBinding(start=start, end=end))
    span = pick(spans, Reason.START_END_NAMES)
    seconds = span.value is not None and {types[span.value.start], types[span.value.end]} <= kinds.FLOAT_TYPES
    return _unless(span, seconds, Reason.INTEGER_SPAN)


def _points_at(column: str, table: str) -> bool:
    """Whether a key column is named after a table (``doc_id`` and ``documents``, ``video_id`` and ``videos``)."""
    stem, name = column.lower().removesuffix("_id"), table.lower()
    return bool(stem) and (name.startswith(stem) or stem == name.removesuffix("s"))


def _doc_key(info: TableInfo, tables: Mapping[str, TableInfo], documents: Sequence[DocumentOption]) -> Choice[str]:
    """How a row names its document: never a bare ``id`` (each table's own).

    Beside another document table, a key column both hold, filled in only when it is named after the document table or
    is that table's stated or sole key. With none, nothing in the tables ties a column to a document, so the rows' own id
    columns are offered and a person picks the one that groups them into documents."""
    identifiers = [c for c in _identifiers(info) if c.lower() != "id"]
    others = [tables[d.table] for d in documents if d.table != info.name]
    if not others:
        return _asked(identifiers, Reason.ID_COLUMN_NAME) if identifiers else Choice(state=ChoiceState.ABSENT)
    shared = [c for c in identifiers if any(c in _identifiers(doc) for doc in others)]
    if not shared:
        return _asked(identifiers, Reason.ID_COLUMN_NAME) if identifiers else Choice(state=ChoiceState.ABSENT)
    choice = pick(shared, Reason.SHARED_ID_COLUMN)
    related = choice.value is not None and all(
        _points_at(choice.value, doc.name) or doc.primary_key == [choice.value] or [c for c in _identifiers(doc) if c.lower() != "id"] == [choice.value]
        for doc in others
        if choice.value in _identifiers(doc)
    )
    return _unless(choice, related, Reason.UNRELATED_KEY)


def _filterable(info: TableInfo, aside: set[str]) -> ListChoice[str]:
    """The filter columns: those a BTree or Bitmap index is built on, filled in; offered beside them, every text,
    whole-number or true-or-false column but a media type's (a filter is an equality Lance answers with or without an
    index, `search.services.filters`), and the topic filter where the table has topic layers."""
    built = {i.columns[0] for i in info.indexes if i.index_type in _FILTER_INDEXES and len(i.columns) == 1}
    indexed = sorted(c.name for c in info.columns if c.name in built and kinds.COMPARED.holds(c))
    claimed = {*_mime_pairs(info).values(), *aside}
    columns = [c.name for c in info.columns if (kinds.KEY.holds(c) or c.arrow_type == "bool") and c.name not in claimed]
    if capability_tables.topic_layer_columns([c.name for c in info.columns]):
        columns.append(capability_tables.TOPIC_FILTER)
    if indexed:
        return ListChoice(state=ChoiceState.SUGGESTED, value=indexed, candidates=columns, reason=Reason.FILTER_INDEX)
    return _asked_list(columns, Reason.FILTER_COLUMNS)


def _words(info: TableInfo, searched: Sequence[str]) -> Choice[FtsBinding]:
    """The column of ``searched``, those a full-text index covers, that the items are found by words in."""
    if searched and info.column(SCORE_COLUMN) is not None:
        return Choice(state=ChoiceState.ABSENT, reason=Reason.OWN_SCORE_COLUMN)
    return pick([FtsBinding(table=info.name, column=column) for column in searched], Reason.FULL_TEXT_INDEX, stated_by=Origin.LANCE)


def _body(info: TableInfo, searched: Sequence[str], aside: Sequence[str]) -> Choice[str]:
    """The text an item is read as: the one text searched, filled in with every other of the table beside it, and asked
    where no one text is."""
    claimed = {*_identifiers(info), *_mime_pairs(info).values(), *aside}
    texts = [c.name for c in info.columns if kinds.WRITTEN.holds(c) and c.name not in claimed]
    if len(found := [name for name in texts if name in searched]) != 1:
        return _asked(texts, Reason.WRITTEN_COLUMNS) if texts else Choice(state=ChoiceState.ABSENT)
    others = [name for name in texts if name not in found]
    return Choice(state=ChoiceState.SUGGESTED, value=found[0], candidates=others, reason=Reason.FULL_TEXT_COLUMN)


def _search(
    info: TableInfo, tables: Mapping[str, TableInfo], documents: Sequence[DocumentOption], samples: Mapping[tuple[str, str], Sequence[str]]
) -> SearchOption:
    could = [c.name for c in info.columns if kinds.KEY.holds(c)]
    if info.primary_key and set(info.primary_key) <= set(could):
        keys: ListChoice[str] = _stated_list(info.primary_key, Reason.PRIMARY_KEY, stated_by=Origin.LANCE)
    elif identifiers := _identifiers(info):
        keys = _asked_list(identifiers, Reason.ID_COLUMN_NAME)
    else:
        keys = _asked_list(could, Reason.KEY_COLUMNS)
    searched = _full_text_columns(info)
    aligned = [c for c in _alignment_candidates(info) if _alignments(samples.get((info.name, c)))]
    body = _body(info, searched, aligned)
    # What is read as the item is neither its name nor a detail beside it.
    aside = {*aligned, *([body.value] if body.value is not None else [])}
    labels = _labels(info, aside)
    atlas_x, atlas_y, atlas_cluster = _places(info)
    return SearchOption(
        row_table=info.name,
        fts=_words(info, searched),
        filterable=_filterable(info, {*searched, *aligned}),
        key_fields=keys,
        doc_key=_doc_key(info, tables, documents),
        time=_spans(info),
        body=body,
        # No table says which column names a row: even one text column may be a body (an OCR text, a transcript).
        title=_asked_list(labels, Reason.TEXT_COLUMNS),
        # A caption is a second line a person may want or not, from the columns a title is picked from: it is asked even
        # where one column fits, since that column is the title's.
        caption=_asked(labels, Reason.TEXT_COLUMNS) if labels else Choice(state=ChoiceState.ABSENT),
        metadata=_asked_list(_details(info, aside), Reason.DETAIL_COLUMNS),
        alignments=pick(aligned, Reason.ALIGNMENT_SAMPLE),
        atlas_x=atlas_x,
        atlas_y=atlas_y,
        atlas_cluster=atlas_cluster,
        atlas_topics=_atlas_topics(info, labels, atlas_x),
    )


def _row_tables(tables: Mapping[str, TableInfo]) -> tuple[list[str], Reason]:
    """The tables whose rows could be the items: those a full-text index makes searchable, else those a vector index
    does, else every table but a frames table."""
    if searched := [name for name, info in sorted(tables.items()) if _full_text_columns(info)]:
        return searched, Reason.FULL_TEXT_TABLES
    if compared := [name for name, info in sorted(tables.items()) if any(i.index_type == "Vector" for i in info.indexes)]:
        return compared, Reason.VECTOR_TABLES
    frames = _frame_tables(tables)
    return [name for name in sorted(tables) if name not in frames], Reason.EVERY_TABLE


def _atlases(tables: Mapping[str, TableInfo]) -> list[AtlasOption]:
    atlases: list[AtlasOption] = []
    for name, info in sorted(tables.items()):
        # An atlas's points are a projection's floating-point coordinates, and its clusters integers.
        numbers = {c.name for c in info.columns if c.arrow_type in kinds.FLOAT_TYPES}
        integers = {c.name for c in info.columns if kinds.WHOLE.holds(c)}
        for x in (c.name for c in info.columns if c.name in numbers):
            found = ATLAS_X.match(x)
            if found is None or f"{found['stem']}_y" not in numbers or f"{found['stem']}_cluster" not in integers:
                continue
            stem = found["stem"]
            atlases.append(AtlasOption(name=stem, table=name, x=x, y=f"{stem}_y", cluster=f"{stem}_cluster"))
    return atlases


def _places(info: TableInfo) -> tuple[Choice[str], Choice[str], Choice[str]]:
    """The x, the y and the groups of an atlas of the table's own rows. Any two numbers could place a row, as they may on a
    plain table's atlas, so they are filled in only where one pair is named as a point's, and the groups only beside such
    a pair, where one column is named as its cluster. None is offered on a table that holds an atlas told by its three
    names (:func:`_atlases`), or fewer than two numbers."""
    absent: Choice[str] = Choice(state=ChoiceState.ABSENT)
    numbers = [c.name for c in info.columns if kinds.NUMBER.holds(c)]
    whole = [c.name for c in info.columns if kinds.WHOLE.holds(c)]
    if len(numbers) < 2 or _atlases({info.name: info}):
        return absent, absent, absent

    def named(value: str, offered: list[str], reason: Reason) -> Choice[str]:
        return Choice(state=ChoiceState.SUGGESTED, value=value, candidates=[c for c in offered if c != value], reason=reason)

    groups = _asked(whole, Reason.WHOLE_NUMBER_COLUMNS) if whole else absent
    called = {name.lower(): name for name in numbers}
    pairs = [(m["stem"], x, y) for name, x in called.items() if (m := _POINT_X.match(name)) and (y := called.get(f"{m['stem']}y"))]
    if len(pairs) != 1:
        return _asked(numbers, Reason.NUMBER_COLUMNS), _asked(numbers, Reason.NUMBER_COLUMNS), groups
    ((stem, x, y),) = pairs
    clusters = [name for name in whole if name.lower() in {"cluster", f"{stem}cluster"}]
    if len(clusters) == 1:
        groups = named(clusters[0], whole, Reason.CLUSTER_NAME)
    return named(x, numbers, Reason.POINT_NAMES), named(y, numbers, Reason.POINT_NAMES), groups


def _atlas_topics(info: TableInfo, labels: Sequence[str], atlas_x: Choice[str]) -> ListChoice[str]:
    """The columns that could say what a point is about, asked where the table's rows could be placed on an atlas."""
    if atlas_x.state is ChoiceState.ABSENT and not _atlases({info.name: info}):
        return ListChoice(state=ChoiceState.ABSENT)
    return _asked_list(labels, Reason.TEXT_COLUMNS)


def _topics_named(declared: Declared, tables: Mapping[str, TableInfo]) -> list[str]:
    """The columns the items' own atlases are described as reading topics from, the broadest first."""
    items = declared.search.row_table if declared.search is not None else None
    space = next((space for space in declared.atlas if space.table == items and space.topics), None)
    if space is None:
        return []
    held = [column.name for column in info.columns] if (info := tables.get(space.table)) is not None else []
    sources = (channel.column or channel.source(held) for channel in space.topic_channels())
    return [column for column in sources if column is not None]


def _whole_atlases(declared: Declared) -> list[AtlasOption]:
    """The atlases ``declared`` draws besides the items' own (:func:`place_of`)."""
    placed = place_of(declared)
    return [AtlasOption(name=a.name, table=a.table, x=a.x, y=a.y, cluster=a.cluster) for a in declared.atlas if a is not placed]


def _diarization(tables: Mapping[str, TableInfo]) -> Choice[str]:
    return pick([name for name, info in sorted(tables.items()) if _shaped(info, capability_tables.TURN_COLUMNS)], Reason.TURN_COLUMNS)


def _topics(tables: Mapping[str, TableInfo]) -> Choice[str]:
    """A topic tree: a JSON column beside the tree's layer and chunk counts."""
    counts = set(capability_tables.TOPIC_COLUMNS)
    found = [
        f"{name}.{c.name}"
        for name, info in sorted(tables.items())
        if _shaped(info, capability_tables.TOPIC_COLUMNS)
        for c in info.columns
        if kinds.JSON.holds(c) and c.name not in counts
    ]
    return pick(found, Reason.TOPIC_TREE_COLUMNS)


def _graphs(tables: Mapping[str, TableInfo]) -> Choice[GraphBinding]:
    """A dataset's graph: the published contract's, where its four tables are there with the columns they are written with;
    else the one its tables' own names tell (:func:`_named_graph`), which a person is asked to confirm."""
    published = [
        graph
        for name in sorted(tables)
        if (prefix := name.removesuffix(graph_contract.ENTITIES)) != name
        and all(_shaped(tables.get(f"{prefix}{suffix}"), columns) for suffix, columns in graph_contract.SHAPES.items())
        and (graph := graph_contract.contract_graph(name, tables, _one_named(tables[f"{prefix}{graph_contract.CHUNKS}"], _CALLED))) is not None
    ]
    if published:
        return pick(published, Reason.GRAPH_TABLES)
    named = _named_graph(tables)
    return Choice(state=ChoiceState.ABSENT) if named is None else _asked([named], Reason.KEYS_NAMED)


def _own_key(info: TableInfo) -> str | None:
    """The one column that names a row of the table: the key Lance states, else its one column named as an id, else ``id``."""
    if info.primary_key:
        return info.primary_key[0] if len(info.primary_key) == 1 else None
    named = _identifiers(info)
    return named[0] if len(named) == 1 else next((c for c in named if c.lower() == "id"), None)


def _named_graph(tables: Mapping[str, TableInfo]) -> GraphBinding | None:
    """The graph the tables' names tell: a table whose key names one row is a node type, and a column of any table that is
    named after a node table, or as an end of a relationship (``source_id``, ``to_id``), and holds what its key holds, is
    one end. A table with two such columns relates the two; two tables named alike as the end's leave it out."""
    keyed: dict[str, tuple[str, ColumnInfo]] = {}
    for name, info in sorted(tables.items()):
        column = info.column(own) if (own := _own_key(info)) is not None else None
        if column is not None and kinds.KEY.holds(column) and name not in _frame_tables(tables):
            keyed[name] = (column.name, column)

    def kind(column: ColumnInfo) -> str:
        return "text" if column.text else column.arrow_type

    def names(column: ColumnInfo, table: str) -> str | None:
        """The node table the values of ``table``'s ``column`` name rows of."""
        end = _END.match(column.name.lower())
        stem = (end["stem"] if end else column.name.lower()).strip("_").removesuffix("_id").removesuffix("id").strip("_")
        alike = [t for t, (_, key) in keyed.items() if kind(key) == kind(column) and stem and _points_at(stem, t)]
        if not alike and end is not None and not stem:
            alike = [t for t, (_, key) in keyed.items() if t != table and kind(key) == kind(column)]
        return alike[0] if len(alike) == 1 else None

    ends = {
        name: [
            (c.name, node)
            for c in info.columns
            if kinds.KEY.holds(c) and (name not in keyed or c.name != keyed[name][0]) and (_IDENTIFIER.search(c.name.lower()) or _END.match(c.name.lower()))
            if (node := names(c, name)) is not None
        ]
        for name, info in sorted(tables.items())
    }
    pairs = [(name, found) for name, found in ends.items() if len(found) == 2 and any(node != name for _, node in found)]
    if not pairs:
        return None
    related = dict.fromkeys(node for _, found in pairs for _, node in found)
    labels = {table: _label(table) for table in related}
    if len({label.lower() for label in labels.values()}) < len(labels):
        return None
    return GraphBinding(
        nodes=[_named_nodes(labels[table], tables[table], keyed[table][0]) for table in related],
        relationships=[
            GraphRelationships(
                type=_word(name).upper(),
                table=name,
                source=labels[source],
                target=labels[target],
                source_key=source_key,
                target_key=target_key,
                kind=_one_named(tables[name], _KIND),
            )
            for name, ((source_key, source), (target_key, target)) in pairs
        ],
    )


#: A column named as one end of a relationship, alone or before what it names (``source``, ``from_id``, ``src_person_id``).
_END = re.compile(r"^(?P<word>source|src|from|target|tgt|to|dst|dest)(?P<stem>(_.*)?)$")
_KIND = re.compile(r"(^|_)(type|kind|relation|category)$")
_CALLED = re.compile(r"(^|_)(name|title|label)$")


def _word(name: str) -> str:
    """``name`` as a graph's names are written (`workbench.lancekit.descriptor.GRAPH_NAME`)."""
    word = re.sub(r"\W", "_", name)[:64]
    return word if word and not word[0].isdigit() else f"_{word[:63]}"


def _label(table: str) -> str:
    """What a row of ``table`` is called: ``people_groups`` holds a ``PeopleGroup``."""
    words = [w for w in _word(table).split("_") if w]
    called = "".join(w[:1].upper() + w[1:] for w in words)
    return _word(called.removesuffix("s") or table)


def _one_named(info: TableInfo, named: re.Pattern[str]) -> str | None:
    """The one text column named as ``named`` says, if one alone is."""
    found = [c.name for c in info.columns if c.text and named.search(c.name.lower())]
    return found[0] if len(found) == 1 else None


def _named_nodes(label: str, info: TableInfo, key: str) -> GraphNodes:
    """A node type over ``info``: a passage where its rows are parts of a document that say something (a document's key
    beside a full-text column), else drawn, called by the one column named as a name."""
    texts = [c.name for c in info.columns if c.text and c.name in _full_text_columns(info)]
    documents = [c for c in _identifiers(info) if c != key]
    if len(texts) == 1 and len(documents) == 1:
        span = _spans(info).value
        passage = GraphPassage(
            document=documents[0], text=texts[0], start=span.start if span else None, end=span.end if span else None, title=_one_named(info, _CALLED)
        )
        return GraphNodes(label=label, table=info.name, key=key, passage=passage)
    return GraphNodes(label=label, table=info.name, key=key, name=_one_named(info, _CALLED), type=_one_named(info, _KIND))


def _vector_facts(tables: Mapping[str, TableInfo]) -> list[VectorFacts]:
    facts: list[VectorFacts] = []
    for name, info in sorted(tables.items()):
        metrics = {i.columns[0]: i.metric for i in info.indexes if i.index_type == "Vector" and len(i.columns) == 1}
        for column in info.columns:
            if column.vector_dim is None:
                continue
            hint = info.embedding_sources.get(column.name)
            facts.append(
                VectorFacts(
                    table=name,
                    column=column.name,
                    dim=column.vector_dim,
                    metric=metrics.get(column.name),
                    source=pick([hint] if hint else [], Reason.EMBEDDING_FUNCTIONS_HINT),
                    model=_asked([], Reason.ONLY_A_PERSON_KNOWS),
                )
            )
    return facts


def _compared(tables: Mapping[str, TableInfo], vectors: Sequence[VectorFacts]) -> Choice[str]:
    """The vectors items could be compared by: those of ``tables``."""
    held = [v for v in vectors if v.table in tables]
    ranked = [f"{v.table}.{v.column}" for v in held if tables[v.table].column(DISTANCE_COLUMN) is None]
    return Choice(state=ChoiceState.ABSENT, reason=Reason.OWN_DISTANCE_COLUMN) if held and not ranked else pick(ranked, Reason.VECTOR_COLUMNS)


def _scores(tables: Mapping[str, TableInfo]) -> Choice[ScoreOption]:
    found = [
        ScoreOption(table=name, column=c.name, model=_asked([], Reason.ONLY_A_PERSON_KNOWS))
        for name, info in sorted(tables.items())
        for c in info.columns
        if c.arrow_type in kinds.FLOAT_TYPES and _SCORE.search(c.name.lower())
    ]
    # A number named as a score may as well be a feature a pipeline computed: whether it is a model's confidence from 0
    # to 1 is only the person's to say, so even one candidate is asked.
    return _asked(found, Reason.SCORE_COLUMN_NAME) if found else Choice(state=ChoiceState.ABSENT)


def suggest(dataset: str, tables: Mapping[str, TableInfo], samples: Mapping[tuple[str, str], Sequence[str]]) -> DescriptorSuggestion:
    """A dataset's descriptor as its tables tell it, for a dataset that carries none.

    Args:
        dataset: The dataset's id.
        tables: The profile of every table the caller could open; a table they could not is not here, and nothing names it.
        samples: The values read of each (table, column) :func:`sampled_columns` names.
    """
    documents = _documents(tables, samples)
    document = pick(documents, Reason.BLOB_COLUMN)
    document = _unless(document, document.value is None or _one_row_per_document(tables[document.value.table]), Reason.SEVERAL_KEY_COLUMNS)
    rows, row_reason = _row_tables(tables)
    vectors = _vector_facts(tables)
    search = pick([_search(tables[name], tables, documents, samples) for name in rows], row_reason)
    # Read of a row's own item, so only from a table that holds the item's key, where the tables tell the key.
    key = search.value.key_fields.value if search.value is not None else None
    of_items = {name: info for name, info in tables.items() if _shaped(info, dict.fromkeys(key or [], kinds.KEY))}
    return DescriptorSuggestion(
        dataset=dataset,
        document=document,
        search=search,
        atlas=_atlases(tables),
        frames=pick(_frames(of_items, samples), Reason.FRAME_INDEX_COLUMN),
        diarization=_diarization(tables),
        topics=_topics(tables),
        graph=_graphs(tables),
        vectors=vectors,
        embeddings=_compared(of_items, vectors),
        scores=_scores(of_items),
    )


def _given[T](value: T | None) -> Choice[T]:
    """A role the descriptor answers: stated by it, or absent where it is silent."""
    if value is None:
        return Choice(state=ChoiceState.ABSENT)
    return Choice(state=ChoiceState.STATED, value=value, stated_by=Origin.DESCRIPTOR, reason=Reason.DESCRIPTOR)


def _given_list[T](values: Sequence[T]) -> ListChoice[T]:
    return _stated_list(values, Reason.DESCRIPTOR, stated_by=Origin.DESCRIPTOR)


def _frames_named(declared: Declared) -> FrameOption | None:
    """The frames ``declared`` names, their thumbnail not said."""
    table, _, picture = declared.capabilities.get("frames", "").partition(".")
    nothing: Choice[str] = Choice(state=ChoiceState.ABSENT)
    return FrameOption(table=table, picture=picture, thumbnail=nothing, thumbnail_mime=nothing) if picture else None


def _told_apart(declared: Declared, tables: Mapping[str, TableInfo]) -> tuple[tuple[list[str], list[MetadataField]], tuple[list[str], list[MetadataField]]]:
    """The titles and details ``declared`` names that the table of the items holds, and those the documents' does: one in
    both is shown with each, and one in neither, which was in one of them, with the items."""
    display = declared.display
    items = tables.get(declared.search.row_table) if declared.search is not None else None
    documents = tables.get(declared.document.table) if declared.document is not None else None

    def of(info: TableInfo | None, *, or_in_neither: bool) -> Callable[[str], bool]:
        return lambda name: (
            (info is not None and info.column(name) is not None)
            or (or_in_neither and all(table is None or table.column(name) is None for table in (items, documents)))
        )

    of_items, of_documents = of(items, or_in_neither=True), of(documents, or_in_neither=False)
    return (
        ([f for f in display.title if of_items(f)], [m for m in display.metadata if of_items(m.field)]),
        ([f for f in display.title if of_documents(f)], [m for m in display.metadata if of_documents(m.field)]),
    )


def from_declared(dataset: str, declared: Declared, tables: Mapping[str, TableInfo], declared_by: DeclaredBy) -> DescriptorSuggestion:
    """A dataset that carries a descriptor, answered from it: every role stated by the descriptor, shown and never asked.
    What Lance states of a vector is read from the tables, and its model is the descriptor's where it names one. A title
    or a detail the descriptor names is shown with each table (the row table, the document table) that holds it, and one
    neither holds with the items.

    The descriptor's default search is its search here; the further searches it declares are not shown.
    """
    document = declared.document
    search = declared.search
    display = declared.display
    models = {(v.table, v.column): v.model for s in declared.searches for v in s.vectors.values() if v.model}
    sampling = declared.sampling
    for binding in (sampling.embeddings, sampling.scores) if sampling else ():
        if binding is not None and binding.model:
            models[(binding.table, binding.column)] = binding.model
    vectors = [v.model_copy(update={"model": _given(models.get((v.table, v.column)))}) for v in _vector_facts(tables)]
    scores = sampling.scores if sampling else None
    embeddings = sampling.embeddings if sampling else None
    capabilities = declared.capabilities
    alignments = capabilities.get("alignments")
    frames = _frames_named(declared)
    small = declared.frames or FrameBinding()

    (row_title, row_metadata), (doc_title, doc_metadata) = _told_apart(declared, tables)
    placed = place_of(declared)
    return DescriptorSuggestion(
        dataset=dataset,
        declared_by=declared_by,
        document=_given(
            None
            if document is None
            else DocumentOption(
                table=document.table,
                media_blob=document.media_blob,
                mime=_given(document.mime),
                kind=_given(document.kind),
                thumbnail=_given(document.thumbnail),
                thumbnail_mime=_given(document.thumbnail_mime),
                time_base=_given(document.time_base),
                title=_given_list(doc_title),
                metadata=_given_list(doc_metadata),
            )
        ),
        search=_given(
            None
            if search is None
            else SearchOption(
                row_table=search.row_table,
                fts=_given(search.fts),
                filterable=_given_list(search.filterable),
                key_fields=_given_list(declared.identity.key_fields),
                doc_key=_given(declared.identity.doc_key),
                time=_given(declared.time),
                body=_given(display.body),
                title=_given_list(row_title),
                caption=_given(display.caption),
                metadata=_given_list(row_metadata),
                alignments=_given(alignments.partition(".")[2] if alignments else None),
                atlas_x=_given(placed and placed.x),
                atlas_y=_given(placed and placed.y),
                atlas_cluster=_given(placed and placed.cluster),
                atlas_topics=_given_list(_topics_named(declared, tables)),
            )
        ),
        atlas=_whole_atlases(declared),
        frames=_given(
            None if frames is None else frames.model_copy(update={"thumbnail": _given(small.thumbnail), "thumbnail_mime": _given(small.thumbnail_mime)})
        ),
        diarization=_given(capabilities.get("diarization")),
        topics=_given(capabilities.get("topics")),
        graph=_given(declared.graph),
        vectors=vectors,
        embeddings=_given(None if embeddings is None else f"{embeddings.table}.{embeddings.column}"),
        scores=_given(None if scores is None else ScoreOption(table=scores.table, column=scores.column, model=_given(scores.model))),
    )


def _filled[T](value: T | None, offered: Choice[T]) -> Choice[T]:
    """``offered`` with what the stamp gives the role filled in, what the tables offer beside it; a role the stamp leaves
    out is asked, never filled in from the tables: the stamp says it has none. What Lance states and the stamp repeats
    stays stated."""
    if value is not None and offered.state is ChoiceState.STATED and offered.value == value:
        return offered
    others = [c for c in (*offered.candidates, *([offered.value] if offered.value is not None else [])) if c != value]
    if value is None:
        return Choice(state=ChoiceState.ASKED if others else ChoiceState.ABSENT, candidates=others, reason=offered.reason)
    return Choice(state=ChoiceState.SUGGESTED, value=value, candidates=others, reason=Reason.DESCRIPTOR)


def _filled_list[T](values: Sequence[T], names: Sequence[str], offered: ListChoice[T], offers: Sequence[str]) -> ListChoice[T]:
    """:func:`_filled` for a list of columns: ``names`` are the columns ``values`` name, ``offers`` those ``offered`` holds."""
    if values and offered.state is ChoiceState.STATED and list(offered.value or []) == list(values):
        return offered
    candidates = list(dict.fromkeys([*names, *offered.candidates, *offers]))
    if not candidates:
        return ListChoice(state=ChoiceState.ABSENT)
    if not values:
        return ListChoice(state=ChoiceState.ASKED, candidates=candidates, reason=offered.reason)
    return ListChoice(state=ChoiceState.SUGGESTED, value=list(values), candidates=candidates, reason=Reason.DESCRIPTOR)


def _filled_columns(values: Sequence[str], offered: ListChoice[str]) -> ListChoice[str]:
    return _filled_list(values, values, offered, offered.value or [])


def _filled_details(values: Sequence[MetadataField], offered: ListChoice[MetadataField]) -> ListChoice[MetadataField]:
    return _filled_list(values, [m.field for m in values], offered, [m.field for m in offered.value or []])


def _swapped[T](value: T | None, offered: Choice[T], same: Callable[[T, T], bool]) -> Choice[T]:
    """:func:`_filled` for a candidate that brings roles of its own: the stamp's takes the place of the tables' own."""
    rest = [c for c in (*offered.candidates, *([offered.value] if offered.value is not None else [])) if value is None or not same(c, value)]
    return _filled(value, Choice(state=ChoiceState.ASKED, candidates=rest, reason=offered.reason))


def from_stamp(dataset: str, stamp: Declared, tables: Mapping[str, TableInfo], samples: Mapping[tuple[str, str], Sequence[str]]) -> DescriptorSuggestion:
    """The suggestion a person changes the description that stands from (ADR 0048), a pipeline's ``stamp`` or one a person
    set: each role it gives filled in, with what the tables offer beside it, so a person changes only what is wrong. A role
    the tables do not hold is filled in all the same, as it was named. Answered with nothing, and built over a stamp
    (`workbench.lancekit.declaring.declare`'s ``base``), it is the stamp itself.

    What the stamp declares and no choice covers (a semantic search, a further search, an atlas's name and colours) is
    not here: an override keeps it. An atlas told by its columns' names that the stamp leaves out is not offered."""
    offered = suggest(dataset, tables, samples)
    display, capabilities = stamp.display, stamp.capabilities
    documents = _documents(tables, samples)
    of_items, of_documents = _told_apart(stamp, tables)

    document: DocumentOption | None = None
    if (binding := stamp.document) is not None:
        info = tables[binding.table]
        nothing: Choice[str] = Choice(state=ChoiceState.ABSENT)
        own = next((d for d in documents if (d.table, d.media_blob) == (binding.table, binding.media_blob)), None) or DocumentOption(
            table=binding.table,
            media_blob=binding.media_blob,
            mime=nothing,
            kind=_kind(None),
            thumbnail=nothing,
            thumbnail_mime=nothing,
            time_base=_time_bases(info),
            title=_asked_list(_labels(info, set()), Reason.TEXT_COLUMNS),
            metadata=_asked_list(_details(info, set()), Reason.DETAIL_COLUMNS),
        )
        title, metadata = of_documents
        document = DocumentOption(
            table=own.table,
            media_blob=own.media_blob,
            mime=_filled(binding.mime, own.mime),
            kind=_filled(binding.kind, own.kind),
            thumbnail=_filled(binding.thumbnail, own.thumbnail),
            thumbnail_mime=_filled(binding.thumbnail_mime, own.thumbnail_mime),
            time_base=_filled(binding.time_base, own.time_base),
            title=_filled_columns(title, own.title),
            metadata=_filled_details(metadata, own.metadata),
        )
    search: SearchOption | None = None
    if stamp.search is not None:
        row = stamp.search.row_table
        own_search = _search(tables[row], tables, documents, samples)
        title, metadata = of_items
        aligned = capabilities.get("alignments")
        placed = place_of(stamp)
        search = SearchOption(
            row_table=row,
            fts=_filled(stamp.search.fts, own_search.fts),
            filterable=_filled_columns(stamp.search.filterable, own_search.filterable),
            key_fields=_filled_columns(stamp.identity.key_fields, own_search.key_fields),
            doc_key=_filled(stamp.identity.doc_key, own_search.doc_key),
            time=_filled(stamp.time, own_search.time),
            body=_filled(display.body, own_search.body),
            title=_filled_columns(title, own_search.title),
            caption=_filled(display.caption, own_search.caption),
            metadata=_filled_details(metadata, own_search.metadata),
            alignments=_filled(aligned.partition(".")[2] if aligned else None, own_search.alignments),
            atlas_x=_filled(placed and placed.x, own_search.atlas_x),
            atlas_y=_filled(placed and placed.y, own_search.atlas_y),
            atlas_cluster=_filled(placed and placed.cluster, own_search.atlas_cluster),
            atlas_topics=_filled_columns(_topics_named(stamp, tables), own_search.atlas_topics),
        )
    frames = _frames_named(stamp)
    if frames is not None:
        own_frames = next((f for f in _frames(tables, samples) if (f.table, f.picture) == (frames.table, frames.picture)), frames)
        small = stamp.frames or FrameBinding()
        frames = own_frames.model_copy(
            update={
                "thumbnail": _filled(small.thumbnail, own_frames.thumbnail),
                "thumbnail_mime": _filled(small.thumbnail_mime, own_frames.thumbnail_mime),
            }
        )
    sampling = stamp.sampling
    scores, embeddings = (sampling.scores, sampling.embeddings) if sampling else (None, None)
    models = {(v.table, v.column): v.model for s in stamp.searches for v in s.vectors.values() if v.model}
    if embeddings is not None and embeddings.model:
        models[(embeddings.table, embeddings.column)] = embeddings.model
    unnamed: Choice[str] = _asked([], Reason.ONLY_A_PERSON_KNOWS)
    named = {key: _filled(model, unnamed) for key, model in models.items()}
    return DescriptorSuggestion(
        dataset=dataset,
        declared_by=DeclaredBy.STAMP,
        document=_swapped(document, offered.document, lambda a, b: (a.table, a.media_blob) == (b.table, b.media_blob)),
        search=_swapped(search, offered.search, lambda a, b: a.row_table == b.row_table),
        atlas=_whole_atlases(stamp),
        frames=_swapped(frames, offered.frames, lambda a, b: (a.table, a.picture) == (b.table, b.picture)),
        diarization=_filled(capabilities.get("diarization"), offered.diarization),
        topics=_filled(capabilities.get("topics"), offered.topics),
        graph=_swapped(stamp.graph, offered.graph, lambda a, b: a.tables() == b.tables()),
        vectors=[v.model_copy(update={"model": named.get((v.table, v.column), v.model)}) for v in offered.vectors],
        embeddings=_filled(None if embeddings is None else f"{embeddings.table}.{embeddings.column}", offered.embeddings),
        scores=_swapped(
            None if scores is None else ScoreOption(table=scores.table, column=scores.column, model=_filled(scores.model, unnamed)),
            offered.scores,
            lambda a, b: (a.table, a.column) == (b.table, b.column),
        ),
    )
