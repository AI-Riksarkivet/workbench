"""A person's answers to a dataset's suggested descriptor, built into a `Declared` (:func:`declare`).

The suggestion (`workbench.lancekit.suggestion`) is made again from the tables whenever answers are built, never taken
from the browser. Each answer is keyed by the path of the choice it answers (:data:`CHOICES`; a vector's model by
``vectors.<table>.<column>.model``) and may fill an asked choice or replace a suggested one, with one of its candidates
where candidates are listed, or with null to leave an optional role out; a model, which no table states, is free text. A
stated choice is never a person's to answer. A choice not answered keeps what the suggestion filled in, and an asked one
stays out, except the row table and its key, without which there is no descriptor, and the model behind a score column or
the vectors rows are compared by, which what sampling measures records. So a role of the description that stands is kept as it
was named though the tables do not hold it, and is read again once they do: only what a person answers is judged
(:func:`refuse_unfit`).

Over a pipeline's stamp (``base``, ADR 0048) the answers change only what they answer: the suggestion is filled in from the
stamp (`workbench.lancekit.suggestion.from_stamp`), and what the stamp declares that no choice covers is kept
(:func:`_kept_of`), so correcting a title loses no semantic search. :func:`differing` says which roles two descriptors give
differently, by the same paths.

A descriptor's titles and details are one list each, read in every table that holds the column (`Display`): the row
table's and the document table's are answered apart, as the form shows them, and joined in that order.
"""

from __future__ import annotations

from collections.abc import Callable, Collection, Mapping, Sequence
from collections.abc import Set as AbstractSet
from http import HTTPStatus
from typing import Final

from pydantic import TypeAdapter
from pydantic import ValidationError as PydanticValidationError

from workbench.exceptions import DomainError
from workbench.lancekit.descriptor import (
    AtlasChannel,
    AtlasSpace,
    Declared,
    Display,
    DocumentBinding,
    EmbeddingBinding,
    FrameBinding,
    GraphBinding,
    Identity,
    MetadataField,
    SamplingBinding,
    ScoreBinding,
    Search,
    TimeBaseColumns,
    TimeBinding,
    fit_descriptor,
    place_of,
    unread,
)
from workbench.lancekit.introspect import TableInfo
from workbench.lancekit.suggestion import Answers, AnswerValue, Choice, ChoiceState, DescriptorSuggestion, ListChoice, Origin, SearchOption


#: Every choice a person answers by its path, besides each vector's model (``vectors.<table>.<column>.model``) and each
#: atlas kept whole (``atlas.<name>``, which only null answers: it leaves that atlas out, as a person who may not write its table must). A
#: document is answered by ``<table>.<blob column>``, the row table by its name, the full-text index by its column, a span
#: by ``[start, end]``, the frames, the topic tree, the embeddings and a score column by ``<table>.<column>``, the speaker
#: turns by their table, the alignments by their column, and the graph by what it is: its node types and relationships.
CHOICES: Final = frozenset(
    {
        "document",
        "document.kind",
        "document.mime",
        "document.thumbnail",
        "document.thumbnail_mime",
        "document.time_base",
        "document.title",
        "document.metadata",
        "search",
        "search.fts",
        "search.filterable",
        "search.key_fields",
        "search.doc_key",
        "search.time",
        "search.body",
        "search.title",
        "search.caption",
        "search.metadata",
        "search.alignments",
        "search.atlas_x",
        "search.atlas_y",
        "search.atlas_cluster",
        "search.atlas_topics",
        "frames",
        "frames.thumbnail",
        "frames.thumbnail_mime",
        "diarization",
        "topics",
        "graph",
        "embeddings",
        "scores",
        "scores.model",
    }
)

_METADATA: Final = TypeAdapter(list[MetadataField])

#: The choices answered by a table, or by a column with its table before it.
_OF_A_TABLE: Final = frozenset({"document", "search", "frames", "diarization", "topics", "embeddings", "scores"})


class AnswerRefused(DomainError):
    """An answer the suggestion does not take: it names no choice, answers a stated one, or picks no candidate."""

    status_code = HTTPStatus.UNPROCESSABLE_CONTENT
    title = "Unprocessable Content"
    problem_type = "about:blank#answer-refused"

    def __init__(self, choice: str, why: str) -> None:
        super().__init__(f"{choice}: {why}", extensions={"choice": choice})


def _unanswerable(path: str, choice: Choice | ListChoice) -> None:
    if choice.state is ChoiceState.STATED:
        by = "Lance" if choice.stated_by is Origin.LANCE else "the dataset's descriptor"
        raise AnswerRefused(path, f"stated by {by}, not a person's to answer")


def _one[T](path: str, choice: Choice[T], answers: Answers, key: Callable[[T], AnswerValue]) -> T | None:
    """The value ``choice`` takes: the answer's candidate, the value filled in where it is not answered, or none."""
    if path not in answers:
        return choice.value
    _unanswerable(path, choice)
    answer = answers[path]
    if answer is None:
        return None
    offered = [*choice.candidates, *([choice.value] if choice.value is not None else [])]
    found = next((candidate for candidate in offered if key(candidate) == answer), None)
    if found is None:
        raise AnswerRefused(path, f"{answer!r} is not among its candidates")
    return found


def _columns(path: str, choice: ListChoice[str], answers: Answers) -> list[str]:
    if path not in answers:
        return list(choice.value or [])
    _unanswerable(path, choice)
    answer = answers[path]
    if answer is None:
        return []
    if not isinstance(answer, list) or not all(isinstance(column, str) for column in answer):
        raise AnswerRefused(path, "names a list of columns")
    offered = {*choice.candidates, *(choice.value or [])}
    if stray := [column for column in answer if column not in offered]:
        raise AnswerRefused(path, f"{', '.join(map(str, stray))} not among its candidates")
    return [str(column) for column in answer]


def _metadata(path: str, choice: ListChoice[MetadataField], answers: Answers) -> list[MetadataField]:
    if path not in answers:
        return list(choice.value or [])
    _unanswerable(path, choice)
    try:
        fields = _METADATA.validate_python(answers[path] or [])
    except PydanticValidationError as exc:
        raise AnswerRefused(path, "names a list of fields, each with its label") from exc
    if stray := [field.field for field in fields if field.field not in choice.candidates]:
        raise AnswerRefused(path, f"{', '.join(stray)} not among its candidates")
    return fields


def _model(path: str, choice: Choice[str], answers: Answers) -> str | None:
    """A model: no table states it, so the answer is the person's own words."""
    if path not in answers:
        return choice.value
    _unanswerable(path, choice)
    answer = answers[path]
    if answer is not None and (not isinstance(answer, str) or not answer.strip() or len(answer) > 256):
        raise AnswerRefused(path, "names the model in at most 256 characters")
    return answer.strip() if isinstance(answer, str) else None


def _graph(choice: Choice[GraphBinding], answers: Answers) -> GraphBinding | None:
    """The graph: the person's own words, as the tables offer candidates and never all there is to say of them.
    :func:`refuse_unfit` judges what it names."""
    if "graph" not in answers:
        return choice.value
    _unanswerable("graph", choice)
    answer = answers["graph"]
    if answer is not None and not isinstance(answer, GraphBinding):
        raise AnswerRefused("graph", "states its node types and the relationships between them")
    return answer


def answers_in(answers: Answers, declared: Declared, hidden: AbstractSet[str] = frozenset()) -> Answers:
    """The ``answers`` a dataset is described by as one reader's form shows them, and sends them again: a graph picked by
    the published contract's name (`workbench.lancekit.graph_contract`) is answered by its binding, as ``declared``, what
    the answers built, states it; and one that names a table of ``hidden``, which that reader is not told of, is not there,
    nor what hangs from it."""
    if isinstance(answers.get("graph"), str):
        stated: Answers = {} if declared.graph is None else {"graph": declared.graph}
        answers = {path: answer for path, answer in answers.items() if path.partition(".")[0] != "graph"} | stated

    def told_of(path: str, answer: AnswerValue) -> bool:
        if isinstance(answer, GraphBinding):
            return hidden.isdisjoint(answer.tables())
        if path in _OF_A_TABLE:
            return not isinstance(answer, str) or answer.partition(".")[0] not in hidden
        return not any(path.startswith(f"vectors.{table}.") for table in hidden)

    kept_back = {path for path, answer in answers.items() if not told_of(path, answer)}
    return {path: answer for path, answer in answers.items() if kept_back.isdisjoint((path, path.partition(".")[0]))}


def _joined[T](first: list[T], then: list[T], key: Callable[[T], str]) -> list[T]:
    """``first`` and then what ``then`` adds to it, each key once."""
    seen: set[str] = set()
    joined: list[T] = []
    for item in (*first, *then):
        if key(item) not in seen:
            seen.add(key(item))
            joined.append(item)
    return joined


def _field_of(field: MetadataField) -> str:
    return field.field


def _span(time: TimeBinding) -> list[str]:
    return [time.start, time.end]


def _pair(time_base: TimeBaseColumns) -> list[str]:
    """A time base's columns as their answer names them, ``[num, den]``."""
    return [time_base.num, time_base.den]


def _left_out(answers: Answers, prefix: str, why: str) -> None:
    """Refuse an answer to a role of an option nobody chose."""
    if stray := sorted(path for path in answers if path.startswith(f"{prefix}.")):
        raise AnswerRefused(stray[0], why)


def _require_title(row_title: ListChoice[str], document_title: ListChoice[str] | None, body: str | None) -> None:
    """Refuse a descriptor that names no title where a column could be one: the candidates the suggestion lists for the
    row table's title, but for the ``body``, and the chosen document table's (text columns, no key or media type column).
    An item with no title is called by its key, which tells a person nothing; a dataset with no such column still saves."""
    row = [name for name in row_title.candidates if name != body]
    could = _joined(row, document_title.candidates if document_title is not None else [], str)
    if could:
        path = "search.title" if row else "document.title"
        raise AnswerRefused(path, f"name what an item is called: {', '.join(could)} could be its title")


def _placed(search: SearchOption, answers: Answers, bases: Sequence[Declared], taken: set[str]) -> AtlasSpace | None:
    """The atlas of the items' own rows: the stamp's, under its name and in its colours, where one of ``bases`` places them
    (`workbench.lancekit.descriptor.place_of`), else one called by its table, or that and a number where an atlas in
    ``taken`` is called so."""
    x = _one("search.atlas_x", search.atlas_x, answers, str)
    y = _one("search.atlas_y", search.atlas_y, answers, str)
    cluster = _one("search.atlas_cluster", search.atlas_cluster, answers, str)
    if x is None and y is None:
        if answers.get("search.atlas_cluster") is not None:
            raise AnswerRefused("search.atlas_cluster", "groups the points of an atlas: name their x and y, or leave it out")
        return None
    if x is None:
        raise AnswerRefused("search.atlas_x", "name the column of a point's x beside its y, or leave both out")
    if y is None:
        raise AnswerRefused("search.atlas_y", "name the column of a point's y beside its x, or leave both out")
    if x == y:
        raise AnswerRefused("search.atlas_y", f"{y!r} is a point's x: its y is another column")
    stamped = next((space for base in bases if (space := place_of(base)) is not None and space.table == search.row_table), None)
    if stamped is not None:
        return stamped.model_copy(update={"x": x, "y": y, "cluster": cluster})
    name = next(name for name in (search.row_table, *(f"{search.row_table}_{n}" for n in range(2, len(taken) + 3))) if name not in taken)
    return AtlasSpace(name=name, table=search.row_table, x=x, y=y, cluster=cluster)


#: The capabilities a choice names; any other a stamp declares is kept as it is.
_CAPABILITIES: Final = frozenset({"frames", "alignments", "diarization", "topics"})


def _kept_of(base: Declared, declared: Declared) -> Declared:
    """``declared`` with what ``base``, the stamp it overrides, declares and no choice covers: the pattern of a document
    key kept; the default search's name, and, while its table is still the items, its vector bindings and reranking; the
    further searches; an atlas's colour channels, and its place among the others; a capability the workbench offers no
    choice of; and whatever else its writer put beside the roles."""
    identity = declared.identity
    if identity.doc_key == base.identity.doc_key:
        identity = identity.model_copy(update={"doc_key_pattern": base.identity.doc_key_pattern})
    first = declared.searches[0]
    default = base.search
    same = next((s for s in base.searches if s.row_table == first.row_table), None)
    if same is not None:
        first = same.model_copy(update={"fts": first.fts, "filterable": first.filterable})
    elif default is not None:
        first = first.model_copy(update={"name": default.name})
    names = [a.name for a in base.atlas]
    kept = {a.name: a for a in base.atlas}
    atlas = [a.model_copy(update={"channels": kept[a.name].channels, "topics": kept[a.name].topics}) if a.name in kept else a for a in declared.atlas]
    return declared.model_copy(
        update={
            **(base.model_extra or {}),
            "identity": identity,
            "searches": [first, *(s for s in base.searches[1:] if s is not same)],
            "atlas": sorted(atlas, key=lambda a: names.index(a.name) if a.name in names else len(names)),
            "capabilities": {**{k: v for k, v in base.capabilities.items() if k not in _CAPABILITIES}, **declared.capabilities},
        }
    )


def _about(space: AtlasSpace, columns: Sequence[str], held: Collection[str], *, stamped: bool) -> AtlasSpace:
    """``space`` with ``columns`` as its topics, the broadest first: one a channel already reads, of the columns ``held``,
    is that channel, and any other is one more after them. A topic taken out is still a colour of a ``stamped`` space,
    whose channels are its writer's; where there is no stamp it was put there as a topic alone, and goes. A new channel is
    called by its column, or that and a number where a colour of another column is called so."""
    channels = space.channels if stamped else [channel for channel in space.channels if channel.name not in space.topics or channel.source(held) in columns]
    named = {channel.source(held): channel for channel in reversed(channels)}
    taken = {channel.name for channel in channels}
    for column in columns:
        if column not in named:
            name = next(name for name in (column, *(f"{column}_{n}" for n in range(2, len(taken) + 3))) if name not in taken)
            taken.add(name)
            named[column] = AtlasChannel(name=name, column=column)
    topics = [named[column] for column in columns]
    return space.model_copy(update={"channels": [*channels, *(topic for topic in topics if topic not in channels)], "topics": [topic.name for topic in topics]})


def _roles(declared: Declared, topics: Collection[str] = ()) -> dict[str, object]:
    """Each role ``declared`` gives, by the path of the choice that answers it, and ``search.other`` and ``atlas`` for what
    no single choice does. ``topics`` are the channels the topics of the items' atlases name there or in the description it
    is held against: the one choice that answers those is their own."""
    document, search, sampling = declared.document, declared.search, declared.sampling
    capabilities = declared.capabilities
    scores, embeddings = (sampling.scores, sampling.embeddings) if sampling else (None, None)
    alignments = capabilities.get("alignments")
    placed = place_of(declared)
    return {
        "document": None if document is None else (document.table, document.media_blob),
        "document.kind": document and document.kind,
        "document.mime": document and document.mime,
        "document.thumbnail": document and document.thumbnail,
        "document.thumbnail_mime": document and document.thumbnail_mime,
        "document.time_base": document and document.time_base,
        "search": search and search.row_table,
        "search.fts": search and search.fts,
        "search.filterable": sorted(search.filterable) if search else [],
        "search.key_fields": declared.identity.key_fields,
        "search.doc_key": declared.identity.doc_key,
        "search.time": declared.time,
        "search.body": declared.display.body,
        "search.title": declared.display.title,
        "search.caption": declared.display.caption,
        "search.metadata": declared.display.metadata,
        "search.alignments": alignments,
        "search.atlas_x": placed and placed.x,
        "search.atlas_y": placed and placed.y,
        "search.atlas_cluster": placed and placed.cluster,
        "search.atlas_topics": [a.topic_channels() for a in declared.atlas if search is not None and a.table == search.row_table and a.topics],
        "search.other": [(s.model_dump(exclude={"fts", "filterable", "row_table"}) if s is search else s.model_dump()) for s in declared.searches],
        "frames": capabilities.get("frames"),
        "frames.thumbnail": declared.frames and declared.frames.thumbnail,
        "frames.thumbnail_mime": declared.frames and declared.frames.thumbnail_mime,
        "diarization": capabilities.get("diarization"),
        "topics": capabilities.get("topics"),
        "graph": declared.graph,
        "atlas": [_apart(a, topics if search is not None and a.table == search.row_table else None, placed=a is placed) for a in declared.atlas],
        "embeddings": None if embeddings is None else (embeddings.table, embeddings.column),
        "embeddings.model": embeddings and embeddings.model,
        "scores": None if scores is None else (scores.table, scores.column),
        "scores.model": scores and scores.model,
    }


def _apart(space: AtlasSpace, topics: Collection[str] | None, *, placed: bool) -> AtlasSpace:
    """``space`` without what choices of their own answer: the ``topics`` of the items' own (None for another's), and where
    the one ``placed`` by their columns stands."""
    about: dict[str, object] = {} if topics is None else {"channels": [c for c in space.channels if c.name not in topics], "topics": []}
    return space.model_copy(update={**about, **({"x": "", "y": "", "cluster": None} if placed else {})})


def differing(one: Declared, other: Declared) -> list[str]:
    """The roles ``one`` and ``other`` give differently, by their paths. A role that brings others of its own (another
    document table) is named alone: what hangs from it differs with it. So is an atlas of the items only one of them
    draws."""
    topics = {name for declared in (one, other) for space in declared.atlas for name in space.topics}
    a, b = _roles(one, topics), _roles(other, topics)
    paths = [path for path in a if a[path] != b[path]]
    if (a["search.atlas_x"] is None) != (b["search.atlas_x"] is None):
        paths = [path for path in paths if not path.startswith("search.atlas_")]
    swapped = {path for path in paths if path in {"document", "frames", "embeddings", "scores"}}
    return [path for path in paths if path.partition(".")[0] not in swapped or path in swapped]


def declare(
    suggestion: DescriptorSuggestion, answers: Answers, base: Declared | None = None, standing: Declared | None = None, *, stamped: bool = False
) -> Declared:
    """The descriptor ``answers`` give ``suggestion``'s dataset, which :func:`refuse_unfit` judges against the tables next.
    ``base`` is the pipeline's stamp it overrides, else the description that stands (:func:`_kept_of`); ``standing`` is that
    description, which the suggestion was made from; ``stamped`` whether ``base`` is a stamp.

    Raises:
        AnswerRefused: An answer names no choice, answers a stated one, or picks what is not a candidate; or the row
            table or its key is left unnamed, or no title is named where a column could be one.
    """
    models = {f"vectors.{v.table}.{v.column}.model": v for v in suggestion.vectors}
    atlases = {f"atlas.{a.name}": a for a in suggestion.atlas}
    # Vectors the tables do not hold now are no fact of theirs, and the model behind them is kept as it was named.
    compared = standing.sampling.embeddings if standing is not None and standing.sampling is not None else None
    lost = None if compared is None or (path := f"vectors.{compared.table}.{compared.column}.model") in models else path
    if stray := sorted(set(answers) - CHOICES - set(models) - set(atlases) - {lost}):
        raise AnswerRefused(stray[0], "names no choice")
    if kept := sorted(path for path in atlases if path in answers and answers[path] is not None):
        raise AnswerRefused(kept[0], "an atlas is kept unless answered null, which leaves it out")

    document = _one("document", suggestion.document, answers, lambda d: f"{d.table}.{d.media_blob}")
    binding: DocumentBinding | None = None
    document_title: list[str] = []
    document_metadata: list[MetadataField] = []
    if document is None:
        _left_out(answers, "document", "no document table is chosen")
    else:
        binding = DocumentBinding(
            table=document.table,
            media_blob=document.media_blob,
            kind=_one("document.kind", document.kind, answers, lambda kind: kind),
            mime=_one("document.mime", document.mime, answers, str),
            thumbnail=_one("document.thumbnail", document.thumbnail, answers, str),
            thumbnail_mime=_one("document.thumbnail_mime", document.thumbnail_mime, answers, str),
            time_base=_one("document.time_base", document.time_base, answers, _pair),
        )
        document_title = _columns("document.title", document.title, answers)
        document_metadata = _metadata("document.metadata", document.metadata, answers)

    search = _one("search", suggestion.search, answers, lambda s: s.row_table)
    if search is None:
        raise AnswerRefused("search", "name the table whose rows are the items")
    key_fields = _columns("search.key_fields", search.key_fields, answers)
    if not key_fields:
        raise AnswerRefused("search.key_fields", "name the columns that make a row's key")
    fts = _one("search.fts", search.fts, answers, lambda f: f.column)
    doc_key = _one("search.doc_key", search.doc_key, answers, str)
    vector_models = {path: _model(path, facts.model, answers) for path, facts in models.items()}

    embeddings = _one("embeddings", suggestion.embeddings, answers, str)
    embedding_model = vector_models.get(f"vectors.{embeddings}.model") if embeddings is not None else None
    if compared is not None and f"vectors.{embeddings}.model" == lost:
        embedding_model = compared.model
    elif embeddings is not None and embedding_model is None:
        # A novelty and a proposal record the model whose space they were measured in: one measured in vectors nobody
        # named cannot be told from one measured after the vectors were made again by another model.
        raise AnswerRefused(f"vectors.{embeddings}.model", "the vectors rows are compared by name the model that made them")
    scores = _one("scores", suggestion.scores, answers, lambda s: f"{s.table}.{s.column}")
    if scores is None:
        _left_out(answers, "scores", "no score column is chosen")
    score_model = _model("scores.model", scores.model, answers) if scores is not None else None
    if scores is not None and score_model is None:
        raise AnswerRefused("scores.model", "a score column names the model that wrote it")
    sampling = SamplingBinding(
        scores=None if scores is None or score_model is None else ScoreBinding(table=scores.table, column=scores.column, model=score_model),
        embeddings=None
        if embeddings is None
        else EmbeddingBinding(table=embeddings.partition(".")[0], column=embeddings.partition(".")[2], model=embedding_model),
    )
    frames = _one("frames", suggestion.frames, answers, lambda f: f"{f.table}.{f.picture}")
    if frames is None:
        _left_out(answers, "frames", "no frames are chosen")
    frame_binding = (
        None
        if frames is None
        else FrameBinding(
            thumbnail=_one("frames.thumbnail", frames.thumbnail, answers, str),
            thumbnail_mime=_one("frames.thumbnail_mime", frames.thumbnail_mime, answers, str),
        )
    )
    alignments = _one("search.alignments", search.alignments, answers, str)
    capabilities = {
        "frames": None if frames is None else f"{frames.table}.{frames.picture}",
        "alignments": None if alignments is None else f"{search.row_table}.{alignments}",
        "diarization": _one("diarization", suggestion.diarization, answers, str),
        "topics": _one("topics", suggestion.topics, answers, str),
    }
    whole = [AtlasSpace(name=a.name, table=a.table, x=a.x, y=a.y, cluster=a.cluster) for path, a in atlases.items() if path not in answers]
    bases = [declared for declared in (standing, base) if declared is not None]
    placed = _placed(search, answers, bases, {atlas.name for source in (suggestion, *bases) for atlas in source.atlas})
    title = _joined(_columns("search.title", search.title, answers), document_title, str)
    body = _one("search.body", search.body, answers, str)
    if not title:
        _require_title(search.title, document.title if document is not None else None, body)
    declared = Declared(
        identity=Identity(key_fields=key_fields, **({"doc_key": doc_key} if doc_key else {})),
        document=binding,
        frames=frame_binding if frame_binding != FrameBinding() else None,
        time=_one("search.time", search.time, answers, _span),
        display=Display(
            title=title,
            body=body,
            caption=_one("search.caption", search.caption, answers, str),
            metadata=_joined(_metadata("search.metadata", search.metadata, answers), document_metadata, _field_of),
        ),
        searches=[Search(row_table=search.row_table, fts=fts, filterable=_columns("search.filterable", search.filterable, answers))],
        atlas=[*whole, *([placed] if placed is not None else [])],
        sampling=sampling if sampling.scores or sampling.embeddings else None,
        capabilities={name: target for name, target in capabilities.items() if target},
        graph=_graph(suggestion.graph, answers),
    )
    if base is not None:
        declared = _kept_of(base, declared)
    return _with_topics(declared, search, answers, standing, stamped=stamped)


def _with_topics(declared: Declared, search: SearchOption, answers: Answers, standing: Declared | None, *, stamped: bool) -> Declared:
    """``declared`` with the topics a person named, now or when they described it last, on every atlas of the items' own
    rows: none where the description ``standing`` draws those rows and names none, which is an answer too."""
    path = "search.atlas_topics"
    topics = _columns(path, search.atlas_topics, answers)
    if topics and path in answers and all(space.table != search.row_table for space in declared.atlas):
        raise AnswerRefused(path, "says what the points of an atlas are about: name their x and y, or leave it out")
    drawn = [space for space in standing.atlas if space.table == search.row_table] if standing is not None else []
    if path not in answers and not topics and (not drawn or any(space.topics for space in drawn)):
        return declared
    held = {*search.atlas_topics.candidates, *(search.atlas_topics.value or [])}
    atlas = [_about(space, topics, held, stamped=stamped) if space.table == search.row_table else space for space in declared.atlas]
    return declared.model_copy(update={"atlas": atlas})


def _answered(declared: Declared, standing: Declared | None) -> Declared:
    """``declared`` with, of each list of columns, those ``standing`` does not name: what a person put in it."""
    if standing is None or standing.search is None or declared.search is None:
        return declared
    kept, details = standing.display, {detail.field for detail in standing.display.metadata}
    display = declared.display.model_copy(
        update={
            "title": [name for name in declared.display.title if name not in kept.title],
            "metadata": [detail for detail in declared.display.metadata if detail.field not in details],
        }
    )
    first = declared.search.model_copy(update={"filterable": [name for name in declared.search.filterable if name not in standing.search.filterable]})
    return declared.model_copy(update={"display": display, "searches": [first, *declared.searches[1:]]})


def refuse_unfit(declared: Declared, tables: Mapping[str, TableInfo], unreadable: Mapping[str, str], standing: Declared | None = None) -> None:
    """Refuse a description a person's answers built where ``tables``, those they opened, do not hold what an answer names;
    ``unreadable`` are the others they know of, each with why it was not opened. What they left as ``standing``, the
    description they changed, names it, and what no answer says (a further search, vectors), is no reason to refuse them:
    it is left out where the dataset is read, as any description's is (`workbench.lancekit.descriptor.fit_descriptor`).

    Raises:
        AnswerRefused: The first choice whose answer does not hold, with why.
    """
    fitted = fit_descriptor(_answered(declared, standing), tables, unread(unreadable))
    before, now = {} if standing is None else _roles(standing), _roles(declared)
    lists = {"search.title", "search.metadata", "search.filterable"}
    left = {path for path in now.keys() - lists if path in before and before[path] == now[path]}
    unfit = {**fitted.unusable, **{path: why for path, why in fitted.left_out.items() if path not in left}}
    if (choice := next((path for path in unfit if path in CHOICES), None)) is not None:
        raise AnswerRefused(choice, unfit[choice])
