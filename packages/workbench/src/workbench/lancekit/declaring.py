"""A person's answers to a dataset's suggested descriptor, built into a `Declared` (:func:`declare`).

The suggestion (`workbench.lancekit.suggestion`) is made again from the tables whenever answers are built, never taken
from the browser. Each answer is keyed by the path of the choice it answers (:data:`CHOICES`; a vector's model by
``vectors.<table>.<column>.model``) and may fill an asked choice or replace a suggested one, with one of its candidates
where candidates are listed, or with null to leave an optional role out; a model, which no table states, is free text. A
stated choice is never a person's to answer. A choice not answered keeps what the suggestion filled in, and an asked one
stays out, except the row table and its key, without which there is no descriptor, and the model behind a score column or
the vectors rows are compared by, which what sampling measures records.

Over a pipeline's stamp (``base``, ADR 0048) the answers change only what they answer: the suggestion is filled in from the
stamp (`workbench.lancekit.suggestion.from_stamp`), and what the stamp declares that no choice covers is kept
(:func:`_kept_of`), so correcting a title loses no semantic search. :func:`differing` says which roles two descriptors give
differently, by the same paths.

A descriptor's titles and details are one list each, read in every table that holds the column (`Display`): the row
table's and the document table's are answered apart, as the form shows them, and joined in that order.
"""

from __future__ import annotations

from collections.abc import Callable
from http import HTTPStatus
from typing import Any, Final

from pydantic import TypeAdapter
from pydantic import ValidationError as PydanticValidationError

from workbench.exceptions import DomainError
from workbench.lancekit.descriptor import (
    AtlasSpace,
    Declared,
    Display,
    DocumentBinding,
    EmbeddingBinding,
    Identity,
    MetadataField,
    SamplingBinding,
    ScoreBinding,
    Search,
    TimeBaseColumns,
    TimeBinding,
)
from workbench.lancekit.suggestion import Answers, AnswerValue, Choice, ChoiceState, DescriptorSuggestion, ListChoice, Origin


#: Every choice a person answers by its path, besides each vector's model (``vectors.<table>.<column>.model``) and each
#: atlas (``atlas.<name>``, which only null answers: it leaves that atlas out, as a person who may not write its table must). A
#: document is answered by ``<table>.<blob column>``, the row table by its name, the full-text index by its column, a span
#: by ``[start, end]``, the frames, the topic tree, the embeddings and a score column by ``<table>.<column>``, the speaker
#: turns by their table, the graph by its entities table, and the alignments and the graph's clip title by their column.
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
        "frames",
        "diarization",
        "topics",
        "graph",
        "graph.clip_title",
        "embeddings",
        "scores",
        "scores.model",
    }
)

_METADATA: Final = TypeAdapter(list[MetadataField])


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


def _require_title(row_title: ListChoice[str], document_title: ListChoice[str] | None) -> None:
    """Refuse a descriptor that names no title where a column could be one: the candidates the suggestion lists for the
    row table's title and the chosen document table's (text columns, no key or media type column, none the body). An
    item with no title is called by its key, which tells a person nothing; a dataset with no such column still saves."""
    row = row_title.candidates
    could = _joined(row, document_title.candidates if document_title is not None else [], str)
    if could:
        path = "search.title" if row else "document.title"
        raise AnswerRefused(path, f"name what an item is called: {', '.join(could)} could be its title")


#: The capabilities a choice names; any other a stamp declares is kept as it is.
_CAPABILITIES: Final = frozenset({"frames", "alignments", "diarization", "topics", "graph"})


def _presets(declared: Declared) -> dict[str, Any]:
    """The graph's presets, which ride beside the typed roles: the column a clip is titled by among them."""
    presets = (declared.model_extra or {}).get("graph_presets")
    return dict(presets) if isinstance(presets, dict) else {}


def _kept_of(base: Declared, declared: Declared) -> Declared:
    """``declared`` with what ``base``, the stamp it overrides, declares and no choice covers: the pattern of a document
    key kept; the default search's name, and, while its table is still the items, its vector bindings and reranking; the
    further searches; an atlas's colour channels; a capability the workbench offers no choice of; the graph's other
    presets while the graph is the same; and whatever else its writer put beside the roles."""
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
    channels = {a.name: a.channels for a in base.atlas}
    extra = {name: value for name, value in (base.model_extra or {}).items() if name != "graph_presets"}
    presets = _presets(declared)
    if declared.capabilities.get("graph") and declared.capabilities.get("graph") == base.capabilities.get("graph"):
        presets = {**{k: v for k, v in _presets(base).items() if k != "clip_title_column"}, **presets}
    return declared.model_copy(
        update={
            **extra,
            **({"graph_presets": presets} if presets else {}),
            "identity": identity,
            "searches": [first, *(s for s in base.searches[1:] if s is not same)],
            "atlas": [a.model_copy(update={"channels": channels.get(a.name, [])}) for a in declared.atlas],
            "capabilities": {**{k: v for k, v in base.capabilities.items() if k not in _CAPABILITIES}, **declared.capabilities},
        }
    )


def _roles(declared: Declared) -> dict[str, object]:
    """Each role ``declared`` gives, by the path of the choice that answers it, and ``search.other`` and ``atlas`` for what
    no single choice does."""
    document, search, sampling = declared.document, declared.search, declared.sampling
    capabilities = declared.capabilities
    scores, embeddings = (sampling.scores, sampling.embeddings) if sampling else (None, None)
    alignments = capabilities.get("alignments")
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
        "search.other": [(s.model_dump(exclude={"fts", "filterable", "row_table"}) if s is search else s.model_dump()) for s in declared.searches],
        "frames": capabilities.get("frames"),
        "diarization": capabilities.get("diarization"),
        "topics": capabilities.get("topics"),
        "graph": capabilities.get("graph"),
        "graph.clip_title": _presets(declared).get("clip_title_column"),
        "atlas": declared.atlas,
        "embeddings": None if embeddings is None else (embeddings.table, embeddings.column),
        "embeddings.model": embeddings and embeddings.model,
        "scores": None if scores is None else (scores.table, scores.column),
        "scores.model": scores and scores.model,
    }


def differing(one: Declared, other: Declared) -> list[str]:
    """The roles ``one`` and ``other`` give differently, by their paths. A role that brings others of its own (another
    document table, another graph) is named alone: what hangs from it differs with it."""
    a, b = _roles(one), _roles(other)
    paths = [path for path in a if a[path] != b[path]]
    swapped = {path for path in paths if path in {"document", "graph", "embeddings", "scores"}}
    return [path for path in paths if path.partition(".")[0] not in swapped or path in swapped]


def declare(suggestion: DescriptorSuggestion, answers: Answers, base: Declared | None = None) -> Declared:
    """The descriptor ``answers`` give ``suggestion``'s dataset; `validate_descriptor` judges it against the tables next.
    ``base`` is the pipeline's stamp it overrides, when there is one (:func:`_kept_of`).

    Raises:
        AnswerRefused: An answer names no choice, answers a stated one, or picks what is not a candidate; or the row
            table or its key is left unnamed, or no title is named where a column could be one.
    """
    models = {f"vectors.{v.table}.{v.column}.model": v for v in suggestion.vectors}
    atlases = {f"atlas.{a.name}": a for a in suggestion.atlas}
    if stray := sorted(set(answers) - CHOICES - set(models) - set(atlases)):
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
    if embeddings is not None and embedding_model is None:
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
    graph = _one("graph", suggestion.graph, answers, lambda g: g.entities)
    if graph is None:
        _left_out(answers, "graph", "no knowledge graph is chosen")
    clip_title = _one("graph.clip_title", graph.clip_title, answers, str) if graph is not None else None
    alignments = _one("search.alignments", search.alignments, answers, str)
    capabilities = {
        "frames": _one("frames", suggestion.frames, answers, str),
        "alignments": None if alignments is None else f"{search.row_table}.{alignments}",
        "diarization": _one("diarization", suggestion.diarization, answers, str),
        "topics": _one("topics", suggestion.topics, answers, str),
        "graph": None if graph is None else graph.entities,
    }
    title = _joined(_columns("search.title", search.title, answers), document_title, str)
    if not title:
        _require_title(search.title, document.title if document is not None else None)
    declared = Declared(
        identity=Identity(key_fields=key_fields, **({"doc_key": doc_key} if doc_key else {})),
        document=binding,
        time=_one("search.time", search.time, answers, _span),
        display=Display(
            title=title,
            body=_one("search.body", search.body, answers, str),
            caption=_one("search.caption", search.caption, answers, str),
            metadata=_joined(_metadata("search.metadata", search.metadata, answers), document_metadata, _field_of),
        ),
        searches=[Search(row_table=search.row_table, fts=fts, filterable=_columns("search.filterable", search.filterable, answers))],
        atlas=[AtlasSpace(name=a.name, table=a.table, x=a.x, y=a.y, cluster=a.cluster) for path, a in atlases.items() if path not in answers],
        sampling=sampling if sampling.scores or sampling.embeddings else None,
        capabilities={name: target for name, target in capabilities.items() if target},
    )
    # The column a graph's clip is titled by is read from the descriptor's `graph_presets`, beside its typed roles.
    if clip_title:
        declared = declared.model_copy(update={"graph_presets": {"clip_title_column": clip_title}})
    return declared if base is None else _kept_of(base, declared)
