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

from workbench.lancekit import capability_tables
from workbench.lancekit.capability_tables import ValueKind
from workbench.lancekit.descriptor import Declared, DeclaredBy, FtsBinding, MediaKind, MetadataField, TimeBaseColumns, TimeBinding
from workbench.lancekit.introspect import ColumnInfo, TableInfo
from workbench.lancekit.keys import FRAME_INDEX_COLUMN


#: How many rows of a media type column are read to tell which kind of media its blob holds.
MIME_SAMPLE_ROWS = 64
#: How many rows of a text column are read to tell whether it holds word alignments: a cell may be a whole transcript's.
ALIGNMENT_SAMPLE_ROWS = 4
#: The most columns one suggestion samples: a read per column, so the reads a suggestion makes are bounded.
COLUMNS_SAMPLED = 32

#: Arrow's JSON extension type, whose values may be JSON as a text column's may.
_JSON_TYPE = "extension<arrow.json>"
_FLOAT_TYPES = frozenset({"float", "double", "halffloat"})
_INTEGER_TYPES = frozenset({"int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64"})
_NUMBER_TYPES = _FLOAT_TYPES | _INTEGER_TYPES
_FILTER_INDEXES = frozenset({"BTree", "Bitmap"})
_MEDIA_KINDS: tuple[MediaKind, ...] = ("image", "audio", "video")

#: A column named as a row's own key, or a key it shares with another table.
_IDENTIFIER = re.compile(r"(^|_)id$")
#: A blob named as another blob's thumbnail.
_THUMBNAIL = re.compile(r"thumb")
#: A column named as a media type column: ``mime`` itself, or ``<anything>_mime``.
_MIME_NAME = re.compile(r"(^|_)mime$")
#: The start of a span, before or after a stem (``start``, ``start_s``, ``t_start``); its end is named alike.
_START = re.compile(r"^(?P<head>.*?)(?P<word>start|begin)(?P<tail>.*)$")
#: The x of an atlas's points; its y and cluster share the stem (``atlas_img_x``, ``atlas_img_y``, ``atlas_img_cluster``).
_ATLAS_X = re.compile(r"^(?P<stem>.+)_x$")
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
    #: A blob beside the frames contract's index column.
    FRAME_INDEX_COLUMN = "frame-index-column"
    #: Tables searchable by a full-text index, else by a vector index, else every table.
    FULL_TEXT_TABLES = "full-text-tables"
    VECTOR_TABLES = "vector-tables"
    EVERY_TABLE = "every-table"
    #: Columns named as ids; none named, every scalar column.
    ID_COLUMN_NAME = "id-column-name"
    SCALAR_COLUMNS = "scalar-columns"
    #: An id column named alike in the row table and the document table.
    SHARED_ID_COLUMN = "shared-id-column"
    #: Two number columns named as a span's start and end.
    START_END_NAMES = "start-end-names"
    #: The full-text indexed column of the row table.
    FULL_TEXT_COLUMN = "full-text-column"
    #: The table's text columns: no table says which one names a row (or a document), so a person always picks it.
    TEXT_COLUMNS = "text-columns"
    #: The table's text and number columns: which are shown beside a row (or a document) is a person's to say.
    DETAIL_COLUMNS = "detail-columns"
    #: A sample of the column's values reads as timed segments, each with its words.
    ALIGNMENT_SAMPLE = "alignment-sample"
    #: A table holding the speaker turns' columns, of the types the speakers' timeline reads.
    TURN_COLUMNS = "turn-columns"
    #: A JSON column beside a topic tree's layer and chunk counts.
    TOPIC_TREE_COLUMNS = "topic-tree-columns"
    #: An entities, chunks, mentions and relationships table of one prefix, each with the columns the graph reads.
    GRAPH_TABLES = "graph-tables"
    #: The graph's chunk table's text columns beside the ones the graph reads itself.
    GRAPH_CHUNK_COLUMNS = "graph-chunk-columns"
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
    that gave them (none for an absent role)."""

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


class AtlasOption(BaseModel):
    """Three columns of one table naming an atlas's points: x, y and a cluster sharing one stem."""

    name: str
    table: str
    x: str
    y: str
    cluster: str


class GraphOption(BaseModel):
    """A knowledge graph's tables, named by its entities table as the ``graph`` capability names them, and the column of
    its chunks table a clip is titled by."""

    entities: str
    clip_title: Choice[str]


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
#: labels, or null to leave a suggested role out. :data:`Answers` keys each by its choice's path
#: (`workbench.lancekit.declaring`).
type AnswerValue = str | list[str] | list[MetadataField] | None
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
    #: The per-chunk frames, as the ``frames`` capability names them (``<table>.<blob column>``).
    frames: Choice[str]
    #: The speaker turns, as the ``diarization`` capability names them (a table).
    diarization: Choice[str]
    #: The topic tree, as the ``topics`` capability names it (``<table>.<hierarchy column>``).
    topics: Choice[str]
    #: The knowledge graph, as the ``graph`` capability names it (its entities table).
    graph: Choice[GraphOption]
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


def _scalar(column: ColumnInfo) -> bool:
    return not column.is_blob and column.vector_dim is None


def _of_kind(info: TableInfo, name: str, kind: ValueKind) -> bool:
    column = info.column(name)
    return column is not None and _is_kind(column, kind)


def _is_kind(column: ColumnInfo, kind: ValueKind) -> bool:
    """Whether ``column`` holds values of ``kind``: text is any Arrow text, a dictionary of names among it."""
    match kind:
        case "text":
            return column.text
        case "integer":
            return column.arrow_type in _INTEGER_TYPES
        case "number":
            return column.arrow_type in _NUMBER_TYPES
        case "key":
            return column.text or column.arrow_type in _INTEGER_TYPES


def _may_be_json(column: ColumnInfo) -> bool:
    return column.text or column.arrow_type == _JSON_TYPE


def _shaped(info: TableInfo | None, columns: Mapping[str, ValueKind]) -> bool:
    """Whether a table holds every column of a capability's contract, each of the kind its door reads."""
    return info is not None and all(_of_kind(info, name, kind) for name, kind in columns.items())


def _named_mime(blob: str, texts: set[str]) -> str | None:
    """The text column named after a blob (``media_blob`` → ``media_mime``, ``thumbnail`` → ``thumbnail_mime``)."""
    return next((name for name in (f"{blob.removesuffix('_blob')}_mime", f"{blob}_mime") if name in texts), None)


def _mime_pairs(info: TableInfo) -> dict[str, str]:
    """Each blob of a table and the media type column paired with it: the text column named after it, else, for the one
    blob no column is named after, the one media type column (``mime`` or ``<anything>_mime``) no other blob is paired
    with."""
    texts = {c.name for c in info.columns if c.text}
    blobs = [c.name for c in info.columns if c.is_blob]
    pairs = {blob: named for blob in blobs if (named := _named_mime(blob, texts)) is not None}
    unpaired = [blob for blob in blobs if blob not in pairs]
    loose = [name for name in sorted(texts) if _MIME_NAME.search(name.lower()) and name not in pairs.values()]
    if len(unpaired) == 1 and len(loose) == 1:
        pairs[unpaired[0]] = loose[0]
    return pairs


def _frame_tables(tables: Mapping[str, TableInfo]) -> set[str]:
    """Tables holding a picture per frame of a chunk: a blob beside the frames contract's index column."""
    return {name for name, info in tables.items() if info.column(FRAME_INDEX_COLUMN) is not None and any(c.is_blob for c in info.columns)}


def _full_text_columns(info: TableInfo) -> list[str]:
    return [i.columns[0] for i in info.indexes if i.index_type == "Inverted" and len(i.columns) == 1]


def _alignment_candidates(info: TableInfo) -> list[str]:
    """The columns of a table that could hold word alignments: text or JSON, and no key, media type or full-text column."""
    claimed = {*_identifiers(info), *_mime_pairs(info).values(), *_full_text_columns(info)}
    return [c.name for c in info.columns if _may_be_json(c) and c.name not in claimed]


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
    named = {value.split("/", 1)[0] for value in sample or ()}
    kinds = [kind for kind in _MEDIA_KINDS if kind in named]
    return pick(kinds, Reason.MIME_SAMPLE) if kinds else _asked(_MEDIA_KINDS, Reason.NO_MIME_SAMPLE)


def _labels(info: TableInfo, aside: set[str]) -> list[str]:
    """A table's text columns that could name a row: no key or media type column, and none in ``aside``."""
    claimed = {*_identifiers(info), *_mime_pairs(info).values(), *aside}
    return [c.name for c in info.columns if c.text and c.name not in claimed]


def _details(info: TableInfo, aside: set[str]) -> list[str]:
    """A table's text and number columns that could be shown beside a row: no key or media type column, and none in
    ``aside``."""
    claimed = {*_identifiers(info), *_mime_pairs(info).values(), *aside}
    return [c.name for c in info.columns if (c.text or c.arrow_type in _NUMBER_TYPES) and c.name not in claimed]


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
        thumbnail = pick(thumbnails, Reason.THUMBNAIL_NAME)
        thumbnail_mime = mimes.get(thumbnail.value) if thumbnail.value else None
        thumbnail_sample = samples.get((name, thumbnail_mime)) if thumbnail_mime else None
        thumbnail = _unless(thumbnail, not thumbnail_sample or any(v.startswith("image/") for v in thumbnail_sample), Reason.NOT_AN_IMAGE)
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
                    thumbnail_mime=_unless(
                        pick([thumbnail_mime] if thumbnail_mime else [], Reason.MIME_COLUMN_NAME), _media_types(thumbnail_sample), Reason.NOT_MEDIA_TYPES
                    ),
                    time_base=time_base,
                    # No table says which column names a document: even one text column may be its body, so it is asked.
                    title=_asked_list(_labels(info, set()), Reason.TEXT_COLUMNS),
                    metadata=_asked_list(_details(info, rate), Reason.DETAIL_COLUMNS),
                )
            )
    return options


def _identifiers(info: TableInfo) -> list[str]:
    return [c.name for c in info.columns if _scalar(c) and _IDENTIFIER.search(c.name.lower())]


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
    types = {c.name: c.arrow_type for c in info.columns if c.arrow_type in _NUMBER_TYPES}
    spans: list[TimeBinding] = []
    for start in sorted(types):
        found = _START.match(start.lower())
        if found is None:
            continue
        end = next((n for n in types if n.lower() == f"{found['head']}end{found['tail']}"), None)
        if end is not None:
            spans.append(TimeBinding(start=start, end=end))
    span = pick(spans, Reason.START_END_NAMES)
    seconds = span.value is not None and {types[span.value.start], types[span.value.end]} <= _FLOAT_TYPES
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
    indexed = sorted({i.columns[0] for i in info.indexes if i.index_type in _FILTER_INDEXES and len(i.columns) == 1})
    claimed = {*_mime_pairs(info).values(), *aside}
    columns = [c.name for c in info.columns if (c.text or c.arrow_type in _INTEGER_TYPES or c.arrow_type == "bool") and c.name not in claimed]
    if capability_tables.topic_layer_columns([c.name for c in info.columns]):
        columns.append(capability_tables.TOPIC_FILTER)
    if indexed:
        return ListChoice(state=ChoiceState.SUGGESTED, value=indexed, candidates=columns, reason=Reason.FILTER_INDEX)
    return _asked_list(columns, Reason.FILTER_COLUMNS)


def _search(
    info: TableInfo, tables: Mapping[str, TableInfo], documents: Sequence[DocumentOption], samples: Mapping[tuple[str, str], Sequence[str]]
) -> SearchOption:
    fts = pick([FtsBinding(table=info.name, column=column) for column in _full_text_columns(info)], Reason.FULL_TEXT_INDEX, stated_by=Origin.LANCE)
    if info.primary_key:
        keys: ListChoice[str] = _stated_list(info.primary_key, Reason.PRIMARY_KEY, stated_by=Origin.LANCE)
    elif identifiers := _identifiers(info):
        keys = _asked_list(identifiers, Reason.ID_COLUMN_NAME)
    else:
        keys = _asked_list([c.name for c in info.columns if _scalar(c)], Reason.SCALAR_COLUMNS)
    bodies = [b.column for b in ([fts.value] if fts.value else fts.candidates)]
    aligned = [c for c in _alignment_candidates(info) if _alignments(samples.get((info.name, c)))]
    aside = {*bodies, *aligned}
    labels = _labels(info, aside)
    return SearchOption(
        row_table=info.name,
        fts=fts,
        filterable=_filterable(info, aside),
        key_fields=keys,
        doc_key=_doc_key(info, tables, documents),
        time=_spans(info),
        body=pick(bodies, Reason.FULL_TEXT_COLUMN),
        # No table says which column names a row: even one text column may be a body (an OCR text, a transcript).
        title=_asked_list(labels, Reason.TEXT_COLUMNS),
        # A caption is a second line a person may want or not, from the columns a title is picked from: it is asked even
        # where one column fits, since that column is the title's.
        caption=_asked(labels, Reason.TEXT_COLUMNS) if labels else Choice(state=ChoiceState.ABSENT),
        metadata=_asked_list(_details(info, aside), Reason.DETAIL_COLUMNS),
        alignments=pick(aligned, Reason.ALIGNMENT_SAMPLE),
    )


def _row_tables(tables: Mapping[str, TableInfo]) -> tuple[list[str], Reason]:
    """The tables whose rows could be the items: those a full-text index makes searchable, else those a vector index
    does, else every table but a frames table."""
    for kind, reason in (("Inverted", Reason.FULL_TEXT_TABLES), ("Vector", Reason.VECTOR_TABLES)):
        found = [name for name, info in sorted(tables.items()) if any(i.index_type == kind for i in info.indexes)]
        if found:
            return found, reason
    frames = _frame_tables(tables)
    return [name for name in sorted(tables) if name not in frames], Reason.EVERY_TABLE


def _atlases(tables: Mapping[str, TableInfo]) -> list[AtlasOption]:
    atlases: list[AtlasOption] = []
    for name, info in sorted(tables.items()):
        # An atlas's points are a projection's floating-point coordinates, and its clusters integers.
        numbers = {c.name for c in info.columns if c.arrow_type in _FLOAT_TYPES}
        integers = {c.name for c in info.columns if c.arrow_type in _INTEGER_TYPES}
        for x in (c.name for c in info.columns if c.name in numbers):
            found = _ATLAS_X.match(x)
            if found is None or f"{found['stem']}_y" not in numbers or f"{found['stem']}_cluster" not in integers:
                continue
            stem = found["stem"]
            atlases.append(AtlasOption(name=stem, table=name, x=x, y=f"{stem}_y", cluster=f"{stem}_cluster"))
    return atlases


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
        if _may_be_json(c) and c.name not in counts
    ]
    return pick(found, Reason.TOPIC_TREE_COLUMNS)


def _graphs(tables: Mapping[str, TableInfo]) -> Choice[GraphOption]:
    """A knowledge graph: each of its four tables, named by one prefix, holding the columns the graph reads; a clip is
    titled by one of its chunk table's other text columns, which a person picks."""
    found: list[GraphOption] = []
    read = set(capability_tables.GRAPH_TABLES[capability_tables.GRAPH_CHUNKS_SUFFIX])
    for name in sorted(tables):
        prefix = name.removesuffix(capability_tables.GRAPH_ENTITIES_SUFFIX)
        if prefix == name or not all(_shaped(tables.get(f"{prefix}{suffix}"), columns) for suffix, columns in capability_tables.GRAPH_TABLES.items()):
            continue
        chunks = tables[f"{prefix}{capability_tables.GRAPH_CHUNKS_SUFFIX}"]
        titles = [c.name for c in chunks.columns if c.text and c.name not in read]
        # Which of them names a clip no table says, as with a row's title: asked, even where one column is left.
        found.append(GraphOption(entities=name, clip_title=_asked(titles, Reason.GRAPH_CHUNK_COLUMNS) if titles else pick([], Reason.GRAPH_CHUNK_COLUMNS)))
    return pick(found, Reason.GRAPH_TABLES)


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


def _scores(tables: Mapping[str, TableInfo]) -> Choice[ScoreOption]:
    found = [
        ScoreOption(table=name, column=c.name, model=_asked([], Reason.ONLY_A_PERSON_KNOWS))
        for name, info in sorted(tables.items())
        for c in info.columns
        if c.arrow_type in _FLOAT_TYPES and _SCORE.search(c.name.lower())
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
    frames = _frame_tables(tables)
    document = pick(documents, Reason.BLOB_COLUMN)
    document = _unless(document, document.value is None or _one_row_per_document(tables[document.value.table]), Reason.SEVERAL_KEY_COLUMNS)
    rows, row_reason = _row_tables(tables)
    vectors = _vector_facts(tables)
    return DescriptorSuggestion(
        dataset=dataset,
        document=document,
        search=pick([_search(tables[name], tables, documents, samples) for name in rows], row_reason),
        atlas=_atlases(tables),
        frames=pick([f"{name}.{c.name}" for name in sorted(frames) for c in tables[name].columns if c.is_blob], Reason.FRAME_INDEX_COLUMN),
        diarization=_diarization(tables),
        topics=_topics(tables),
        graph=_graphs(tables),
        vectors=vectors,
        embeddings=pick([f"{v.table}.{v.column}" for v in vectors], Reason.VECTOR_COLUMNS),
        scores=_scores(tables),
    )


def _given[T](value: T | None) -> Choice[T]:
    """A role the descriptor answers: stated by it, or absent where it is silent."""
    if value is None:
        return Choice(state=ChoiceState.ABSENT)
    return Choice(state=ChoiceState.STATED, value=value, stated_by=Origin.DESCRIPTOR, reason=Reason.DESCRIPTOR)


def _given_list[T](values: Sequence[T]) -> ListChoice[T]:
    return _stated_list(values, Reason.DESCRIPTOR, stated_by=Origin.DESCRIPTOR)


def _clip_title(declared: Declared) -> str | None:
    """The graph's clip title column, from the descriptor's ``graph_presets``."""
    presets = (declared.model_extra or {}).get("graph_presets")
    column = presets.get("clip_title_column") if isinstance(presets, dict) else None
    return column if isinstance(column, str) else None


def from_declared(dataset: str, declared: Declared, tables: Mapping[str, TableInfo], declared_by: DeclaredBy) -> DescriptorSuggestion:
    """A dataset that carries a descriptor, answered from it: every role stated by the descriptor, shown and never asked.
    What Lance states of a vector is read from the tables, and its model is the descriptor's where it names one. A title
    or a detail the descriptor names is shown with each table (the row table, the document table) that holds it.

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
    graph = capabilities.get("graph")

    def held_by(table: str | None) -> tuple[ListChoice[str], ListChoice[MetadataField]]:
        info = tables.get(table) if table else None
        if info is None:
            return _given_list([]), _given_list([])
        return (
            _given_list([f for f in display.title if info.column(f) is not None]),
            _given_list([m for m in display.metadata if info.column(m.field) is not None]),
        )

    doc_title, doc_metadata = held_by(document.table if document else None)
    row_title, row_metadata = held_by(search.row_table if search else None)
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
                title=doc_title,
                metadata=doc_metadata,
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
                title=row_title,
                caption=_given(display.caption),
                metadata=row_metadata,
                alignments=_given(alignments.partition(".")[2] if alignments else None),
            )
        ),
        atlas=[AtlasOption(name=a.name, table=a.table, x=a.x, y=a.y, cluster=a.cluster) for a in declared.atlas],
        frames=_given(capabilities.get("frames")),
        diarization=_given(capabilities.get("diarization")),
        topics=_given(capabilities.get("topics")),
        graph=_given(None if graph is None else GraphOption(entities=graph, clip_title=_given(_clip_title(declared)))),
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
        return Choice(state=ChoiceState.ASKED, candidates=others, reason=offered.reason) if others else Choice(state=ChoiceState.ABSENT)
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
    """The suggestion a person overrides a pipeline's ``stamp`` from (ADR 0048): each role the stamp gives filled in, with
    what the tables offer beside it, so a person changes only what is wrong. Answered with nothing, and built over the
    stamp (`workbench.lancekit.declaring.declare`'s ``base``), it is the stamp itself.

    What the stamp declares and no choice covers (a semantic search, a further search, an atlas's name and colours) is
    not here: an override keeps it. An atlas the stamp leaves out is not offered."""
    offered = suggest(dataset, tables, samples)
    display, capabilities = stamp.display, stamp.capabilities
    documents = _documents(tables, samples)

    def held(table: str) -> tuple[list[str], list[MetadataField]]:
        info = tables[table]
        return [f for f in display.title if info.column(f) is not None], [m for m in display.metadata if info.column(m.field) is not None]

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
        title, metadata = held(binding.table)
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
        title, metadata = held(row)
        aligned = capabilities.get("alignments")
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
        )
    sampling = stamp.sampling
    scores, embeddings = (sampling.scores, sampling.embeddings) if sampling else (None, None)
    models = {(v.table, v.column): v.model for s in stamp.searches for v in s.vectors.values() if v.model}
    if embeddings is not None and embeddings.model:
        models[(embeddings.table, embeddings.column)] = embeddings.model
    unnamed: Choice[str] = _asked([], Reason.ONLY_A_PERSON_KNOWS)
    named = {key: _filled(model, unnamed) for key, model in models.items()}
    entities = capabilities.get("graph")
    graph: GraphOption | None = None
    if entities is not None:
        own_graph = next((g for g in (*offered.graph.candidates, offered.graph.value) if g is not None and g.entities == entities), None)
        graph = GraphOption(entities=entities, clip_title=_filled(_clip_title(stamp), own_graph.clip_title if own_graph else Choice(state=ChoiceState.ABSENT)))
    return DescriptorSuggestion(
        dataset=dataset,
        declared_by=DeclaredBy.STAMP,
        document=_swapped(document, offered.document, lambda a, b: (a.table, a.media_blob) == (b.table, b.media_blob)),
        search=_swapped(search, offered.search, lambda a, b: a.row_table == b.row_table),
        atlas=[AtlasOption(name=a.name, table=a.table, x=a.x, y=a.y, cluster=a.cluster) for a in stamp.atlas],
        frames=_filled(capabilities.get("frames"), offered.frames),
        diarization=_filled(capabilities.get("diarization"), offered.diarization),
        topics=_filled(capabilities.get("topics"), offered.topics),
        graph=_swapped(graph, offered.graph, lambda a, b: a.entities == b.entities),
        vectors=[v.model_copy(update={"model": named.get((v.table, v.column), v.model)}) for v in offered.vectors],
        embeddings=_filled(None if embeddings is None else f"{embeddings.table}.{embeddings.column}", offered.embeddings),
        scores=_swapped(
            None if scores is None else ScoreOption(table=scores.table, column=scores.column, model=_filled(scores.model, unnamed)),
            offered.scores,
            lambda a, b: (a.table, a.column) == (b.table, b.column),
        ),
    )
