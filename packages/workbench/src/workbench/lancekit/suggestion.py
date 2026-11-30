"""A suggested descriptor for a dataset: each role a descriptor declares, with whether Lance states it, one candidate fits
it, or a person is asked, and which rule said so.

Built from the profile `workbench.lancekit.introspect` reads of each table the caller could open, and from a bounded
sample of each media type column beside a blob (:func:`mime_columns` names them; the door reads them). One rule holds for
every role: it is filled in only where exactly one candidate fits (:func:`pick`). Two candidates are a choice a person
makes, never a guess applied. What Lance itself states (a full-text index and its language, the filter indices, an
unenforced primary key, a vector's dimension and metric) is ``stated`` and never asked. A dataset that carries a
descriptor git or its writer gives (the deployment's file, the writer's stamp) is answered from it
(:func:`from_declared`), every role stated by it; one a person described is suggested afresh, beside their answers.

Pure: no table is opened here, so each rule is testable on profiles alone. A person's answers and the values filled in
build a `Declared` in `workbench.lancekit.declaring`, never in a browser.
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from enum import StrEnum

from pydantic import BaseModel, Field

from workbench.lancekit.descriptor import Declared, DeclaredBy, FtsBinding, MediaKind, MetadataField, TimeBinding
from workbench.lancekit.introspect import ColumnInfo, TableInfo
from workbench.lancekit.keys import FRAME_INDEX_COLUMN


#: How many rows of a media type column are read to tell which kind of media its blob holds.
MIME_SAMPLE_ROWS = 64
#: The most media type columns one suggestion samples: a dataset has a few blob columns, and a read per column is bounded.
MIME_COLUMNS_SAMPLED = 16

_TEXT_TYPES = frozenset({"string", "large_string"})
_NUMBER_TYPES = frozenset({"float", "double", "halffloat", "int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64"})
_FLOAT_TYPES = frozenset({"float", "double", "halffloat"})
_INTEGER_TYPES = frozenset({"int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64"})
_FILTER_INDEXES = frozenset({"BTree", "Bitmap"})
_MEDIA_KINDS: tuple[MediaKind, ...] = ("image", "audio", "video")

#: A column named as a row's own key, or a key it shares with another table.
_IDENTIFIER = re.compile(r"(^|_)id$")
#: A blob named as another blob's thumbnail.
_THUMBNAIL = re.compile(r"thumb")
#: The start of a span, before or after a stem (``start``, ``start_s``, ``t_start``); its end is named alike.
_START = re.compile(r"^(?P<head>.*?)(?P<word>start|begin)(?P<tail>.*)$")
#: The x of an atlas's points; its y and cluster share the stem (``atlas_img_x``, ``atlas_img_y``, ``atlas_img_cluster``).
_ATLAS_X = re.compile(r"^(?P<stem>.+)_x$")
#: A column a writer stored a model's confidence in.
_SCORE = re.compile(r"(^|_)(score|confidence)$")


class Reason(StrEnum):
    """The rule that gave a role its candidates; the role's state says how many fit."""

    #: The dataset's own descriptor states it.
    DESCRIPTOR = "descriptor"
    FULL_TEXT_INDEX = "full-text-index"
    FILTER_INDEX = "filter-index"
    PRIMARY_KEY = "primary-key"
    #: A blob column outside a frames table, its thumbnails aside.
    BLOB_COLUMN = "blob-column"
    #: A media type column named after its blob (``media_blob`` → ``media_mime``).
    MIME_COLUMN_NAME = "mime-column-name"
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
    #: The row table's text columns: which name a row is a person's to say.
    TEXT_COLUMNS = "text-columns"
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
    metadata: ListChoice[MetadataField]


class AtlasOption(BaseModel):
    """Three columns of one table naming an atlas's points: x, y and a cluster sharing one stem."""

    name: str
    table: str
    x: str
    y: str
    cluster: str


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
    #: Who declared the dataset's descriptor, if anyone: git's file or the writer's stamp (every role stated by it), or a
    #: person (their answers are `answers`, beside a suggestion made afresh).
    declared_by: DeclaredBy | None = None
    document: Choice[DocumentOption]
    search: Choice[SearchOption]
    atlas: list[AtlasOption]
    #: The per-chunk frames, as the ``frames`` capability names them (``<table>.<blob column>``).
    frames: Choice[str]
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
    return ListChoice(state=ChoiceState.ASKED, candidates=list(candidates), reason=reason)


def _stated_list[T](values: Sequence[T], reason: Reason, *, stated_by: Origin) -> ListChoice[T]:
    """Columns the table (or the descriptor) states; none stated leaves the role absent."""
    if not values:
        return ListChoice(state=ChoiceState.ABSENT)
    return ListChoice(state=ChoiceState.STATED, value=list(values), stated_by=stated_by, reason=reason)


def _scalar(column: ColumnInfo) -> bool:
    return not column.is_blob and column.vector_dim is None


def _mime_of(info: TableInfo, blob: str) -> str | None:
    """The media type column paired with a blob by name (``media_blob`` → ``media_mime``, ``thumbnail`` → ``thumbnail_mime``)."""
    names = {f"{blob.removesuffix('_blob')}_mime", f"{blob}_mime"}
    return next((c.name for c in info.columns if c.name in names and c.arrow_type in _TEXT_TYPES), None)


def _frame_tables(tables: Mapping[str, TableInfo]) -> set[str]:
    """Tables holding a picture per frame of a chunk: a blob beside the frames contract's index column."""
    return {name for name, info in tables.items() if info.column(FRAME_INDEX_COLUMN) is not None and any(c.is_blob for c in info.columns)}


def mime_columns(tables: Mapping[str, TableInfo]) -> list[tuple[str, str]]:
    """The (table, column) pairs a suggestion reads a sample of: each media type column paired with a blob, at most
    :data:`MIME_COLUMNS_SAMPLED`, in table and column order."""
    pairs = [
        (name, mime) for name, info in sorted(tables.items()) for column in info.columns if column.is_blob and (mime := _mime_of(info, column.name)) is not None
    ]
    return pairs[:MIME_COLUMNS_SAMPLED]


def _media_types(sample: Sequence[str] | None) -> bool:
    """Whether a sample reads as media types: nothing sampled is no evidence against it."""
    return not sample or any("/" in value for value in sample)


def _one_row_per_document(info: TableInfo) -> bool:
    """Whether a table's rows look like documents rather than their parts: one key column at most."""
    return len(info.primary_key) == 1 if info.primary_key else len(_identifiers(info)) <= 1


def _kind(sample: Sequence[str] | None) -> Choice[MediaKind]:
    """The kind of media a sample of media types names; asked from every kind when there is no sample to read."""
    named = {value.split("/", 1)[0] for value in sample or ()}
    kinds = [kind for kind in _MEDIA_KINDS if kind in named]
    return pick(kinds, Reason.MIME_SAMPLE) if kinds else _asked(_MEDIA_KINDS, Reason.NO_MIME_SAMPLE)


def _documents(tables: Mapping[str, TableInfo], mimes: Mapping[tuple[str, str], Sequence[str]]) -> list[DocumentOption]:
    frames = _frame_tables(tables)
    options: list[DocumentOption] = []
    for name, info in sorted(tables.items()):
        if name in frames:
            continue
        blobs = [c.name for c in info.columns if c.is_blob]
        thumbnails = [b for b in blobs if _THUMBNAIL.search(b.lower())] if len(blobs) > 1 else []
        thumbnail = pick(thumbnails, Reason.THUMBNAIL_NAME)
        thumbnail_mime = _mime_of(info, thumbnail.value) if thumbnail.value else None
        thumbnail_sample = mimes.get((name, thumbnail_mime)) if thumbnail_mime else None
        thumbnail = _unless(thumbnail, not thumbnail_sample or any(v.startswith("image/") for v in thumbnail_sample), Reason.NOT_AN_IMAGE)
        for blob in (b for b in blobs if b not in thumbnails):
            mime = _mime_of(info, blob)
            sample = mimes.get((name, mime)) if mime else None
            options.append(
                DocumentOption(
                    table=name,
                    media_blob=blob,
                    mime=_unless(pick([mime] if mime else [], Reason.MIME_COLUMN_NAME), _media_types(sample), Reason.NOT_MEDIA_TYPES),
                    kind=_kind(sample),
                    thumbnail=thumbnail,
                    thumbnail_mime=_unless(
                        pick([thumbnail_mime] if thumbnail_mime else [], Reason.MIME_COLUMN_NAME), _media_types(thumbnail_sample), Reason.NOT_MEDIA_TYPES
                    ),
                )
            )
    return options


def _identifiers(info: TableInfo) -> list[str]:
    return [c.name for c in info.columns if _scalar(c) and _IDENTIFIER.search(c.name.lower())]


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
    """How a row names its document: a key column the row table and a document table both hold, never a bare ``id``
    (each table's own). Filled in only when it is named after the document table or is that table's stated or sole key."""
    identifiers = [c for c in _identifiers(info) if c.lower() != "id"]
    others = [tables[d.table] for d in documents if d.table != info.name]
    shared = [c for c in identifiers if any(c in _identifiers(doc) for doc in others)]
    if not shared:
        return _asked(identifiers, Reason.ID_COLUMN_NAME) if identifiers and others else Choice(state=ChoiceState.ABSENT)
    choice = pick(shared, Reason.SHARED_ID_COLUMN)
    related = choice.value is not None and all(
        _points_at(choice.value, doc.name) or doc.primary_key == [choice.value] or [c for c in _identifiers(doc) if c.lower() != "id"] == [choice.value]
        for doc in others
        if choice.value in _identifiers(doc)
    )
    return _unless(choice, related, Reason.UNRELATED_KEY)


def _search(info: TableInfo, tables: Mapping[str, TableInfo], documents: Sequence[DocumentOption]) -> SearchOption:
    texts = [i for i in info.indexes if i.index_type == "Inverted" and len(i.columns) == 1]
    fts = pick([FtsBinding(table=info.name, column=i.columns[0]) for i in texts], Reason.FULL_TEXT_INDEX, stated_by=Origin.LANCE)
    filters = sorted({i.columns[0] for i in info.indexes if i.index_type in _FILTER_INDEXES and len(i.columns) == 1})
    identifiers = _identifiers(info)
    if info.primary_key:
        keys: ListChoice[str] = _stated_list(info.primary_key, Reason.PRIMARY_KEY, stated_by=Origin.LANCE)
    elif identifiers:
        keys = _asked_list(identifiers, Reason.ID_COLUMN_NAME)
    else:
        keys = _asked_list([c.name for c in info.columns if _scalar(c)], Reason.SCALAR_COLUMNS)
    bodies = [b.column for b in ([fts.value] if fts.value else fts.candidates)]
    labels = [
        c.name for c in info.columns if c.arrow_type in _TEXT_TYPES and c.name not in bodies and c.name not in identifiers and not c.name.endswith("_mime")
    ]
    return SearchOption(
        row_table=info.name,
        fts=fts,
        filterable=_stated_list(filters, Reason.FILTER_INDEX, stated_by=Origin.LANCE),
        key_fields=keys,
        doc_key=_doc_key(info, tables, documents),
        time=_spans(info),
        body=pick(bodies, Reason.FULL_TEXT_COLUMN),
        title=_asked_list(labels, Reason.TEXT_COLUMNS),
        metadata=_asked_list(labels, Reason.TEXT_COLUMNS),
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


def suggest(dataset: str, tables: Mapping[str, TableInfo], mimes: Mapping[tuple[str, str], Sequence[str]]) -> DescriptorSuggestion:
    """A dataset's descriptor as its tables tell it, for a dataset that carries none.

    Args:
        dataset: The dataset's id.
        tables: The profile of every table the caller could open; a table they could not is not here, and nothing names it.
        mimes: A sample of the values of each (table, column) :func:`mime_columns` names.
    """
    documents = _documents(tables, mimes)
    frames = _frame_tables(tables)
    document = pick(documents, Reason.BLOB_COLUMN)
    document = _unless(document, document.value is None or _one_row_per_document(tables[document.value.table]), Reason.SEVERAL_KEY_COLUMNS)
    rows, row_reason = _row_tables(tables)
    vectors = _vector_facts(tables)
    return DescriptorSuggestion(
        dataset=dataset,
        document=document,
        search=pick([_search(tables[name], tables, documents) for name in rows], row_reason),
        atlas=_atlases(tables),
        frames=pick([f"{name}.{c.name}" for name in sorted(frames) for c in tables[name].columns if c.is_blob], Reason.FRAME_INDEX_COLUMN),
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


def from_declared(dataset: str, declared: Declared, tables: Mapping[str, TableInfo], declared_by: DeclaredBy) -> DescriptorSuggestion:
    """A dataset that carries a descriptor, answered from it: every role stated by the descriptor, shown and never asked.
    What Lance states of a vector is read from the tables, and its model is the descriptor's where it names one.

    The descriptor's default search is its search here; the further searches it declares are not shown.
    """
    document = declared.document
    search = declared.search
    models = {(v.table, v.column): v.model for s in declared.searches for v in s.vectors.values() if v.model}
    sampling = declared.sampling
    for binding in (sampling.embeddings, sampling.scores) if sampling else ():
        if binding is not None and binding.model:
            models[(binding.table, binding.column)] = binding.model
    vectors = [v.model_copy(update={"model": _given(models.get((v.table, v.column)))}) for v in _vector_facts(tables)]
    scores = sampling.scores if sampling else None
    embeddings = sampling.embeddings if sampling else None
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
                body=_given(declared.display.body),
                title=_given_list(declared.display.title),
                metadata=_given_list(declared.display.metadata),
            )
        ),
        atlas=[AtlasOption(name=a.name, table=a.table, x=a.x, y=a.y, cluster=a.cluster) for a in declared.atlas],
        frames=_given(declared.capabilities.get("frames")),
        vectors=vectors,
        embeddings=_given(None if embeddings is None else f"{embeddings.table}.{embeddings.column}"),
        scores=_given(None if scores is None else ScoreOption(table=scores.table, column=scores.column, model=_given(scores.model))),
    )
