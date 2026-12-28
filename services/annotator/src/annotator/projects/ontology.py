"""The labeling task's ONE definition — taxonomy, tools, attributes and relations together.

ONE DOCUMENT IS THE WHOLE TASK DEFINITION, so the taxonomy, the tools, what is required and the attributes cannot
disagree: a class list and a separate enforcement template that nothing cross-checks would accept a project whose
taxonomy says polygon while its enforcement refuses every polygon, stamp a published table with one class list while
submit enforces another, and leave the closed set of classes out of scope where a submit is judged. The closed set is
the reason a class list is a first-class object in CVAT, Encord and SuperAnnotate.

It is the property Label Studio has, without its transport. We keep it as a structured Pydantic object rather than an
XML DSL because in Label Studio the semantics are NOT in the document — a tool is the tag CLASS name, hardcoded in the
implementation, so reproducing it means shipping ~60 tag classes to express what `ShapeType` already says in six. A
text projection can be generated from this model later; the reverse is not true.

`kind` IS NOT AN ENUM, deliberately. A closed set of task-type names would enforce nothing (a name changes no
behaviour) while a new task type would mean editing Python. The verified position across the ecosystem is that a task-type name buys a shared
VOCABULARY, not a contract: Hugging Face's 57 pipeline ids exist (their own header says so) for
widget selection, endpoint routing and search facets, and only 31 of them carry any JSON Schema at
all. So `kind` is a free string, aligned with those ids by convention, and the enforceable contract
lives in the classes and relations below.
"""

from __future__ import annotations

import re
from collections.abc import Iterator, Mapping, Sequence
from functools import cached_property
from typing import Annotated, Any, Final, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator

from annotator.text import MAX_NAME, MAX_UNIT_KEY, Shown, Text, counted
from workbench.media_time import TimeBase
from workbench.published_labels import MAX_LEVELS


#: The longest name of a class, and of a part of the definition beside it: an attribute, a relation.
MAX_CLASS: Final = 128
MAX_PART: Final = 64

#: The drawable primitives. A class declares which of these it may be drawn with, so "allowed tools"
#: is derived from the taxonomy rather than declared beside it where the two can disagree.
ShapeType = Literal["bbox", "polygon", "mask", "keypoint", "polyline", "segment", "tag", "text"]
MediaKind = Literal["image", "audio", "video", "text"]
AttrType = Literal["free", "int", "enum", "bool"]

#: The shapes an item of each kind of media can be marked with: a picture is drawn on, a recording marked along its time,
#: a film both, and a text by the words selected in it; any item can be tagged as a whole, and may hold text. The app
#: states the same table (`MARKS_OF`, `@workbench/labeling/shape-types`) and says before a send what this refuses.
_DRAWN: Final[frozenset[ShapeType]] = frozenset({"bbox", "polygon", "mask", "keypoint", "polyline"})
_IN_TIME: Final[frozenset[ShapeType]] = frozenset({"segment"})
_ON_ANY: Final[frozenset[ShapeType]] = frozenset({"tag", "text"})
MARKS_OF: Final[dict[MediaKind, frozenset[ShapeType]]] = {
    "image": _DRAWN | _ON_ANY,
    "audio": _ON_ANY | _IN_TIME,
    "video": _DRAWN | _ON_ANY | _IN_TIME,
    "text": _ON_ANY,
}
#: Each kind of media as a refusal names one item of it.
_ONE_OF: Final[dict[MediaKind, str]] = {"image": "a picture", "audio": "a recording", "video": "a film", "text": "a text"}
#: Each shape as a refusal names it, in the words the app offers it under where a class is marked (`SHAPE_TYPE_LABELS`,
#: `@workbench/labeling/shape-types`).
_SHAPE_NAMES: Final[dict[ShapeType, str]] = {
    "bbox": "Rectangle",
    "polygon": "Polygon",
    "mask": "Mask",
    "keypoint": "Point",
    "polyline": "Line",
    "segment": "Segment",
    "tag": "Tag",
    "text": "Text",
}


def _shape_name(shape_type: str) -> str:
    return {**_SHAPE_NAMES}.get(shape_type, shape_type)


class OutputAttr(BaseModel):
    """One typed field an annotation of its owning class must (or may) answer.

    `extra="forbid"` because every enforcement-bearing field here defaults PERMISSIVE: a typo in
    `required` would otherwise be dropped silently and the create still answer 201, leaving a
    project that advertises a contract it does not apply.
    """

    model_config = ConfigDict(extra="forbid")

    name: Annotated[Text, Field(min_length=1, max_length=MAX_PART)]
    type: AttrType = "free"
    #: `enum` only — the closed set of legal values. Ignored (and rejected) for other types, because
    #: silently accepting `choices` on a `free` field advertises a constraint nothing applies.
    choices: list[Text] = Field(default_factory=list)
    required: bool = False

    @model_validator(mode="after")
    def _choices_belong_to_enums(self) -> OutputAttr:
        if self.choices and self.type != "enum":
            raise ValueError(f"attribute {self.name!r}: `choices` is meaningful only for type='enum', not {self.type!r}")
        if self.type == "enum" and not self.choices:
            raise ValueError(f"attribute {self.name!r}: type='enum' needs a non-empty `choices`")
        return self


class ClassExample(BaseModel):
    """One item of a dataset that shows a class: where a person looks to see what it means. A name and never a grant: it
    is opened as any link to the item is, under the reader's own rights."""

    model_config = ConfigDict(extra="forbid")

    #: The dataset by its id (`<source>~<namespace>`).
    dataset: Annotated[Text, Field(min_length=1)]
    #: The item's key path in it, as an item sent from there names its unit (`ItemSource.keys`).
    key: Annotated[Text, Field(min_length=1)]
    #: The search whose table it is a row of, by its name, where that is not the dataset's default: one key in two tables is
    #: two items.
    table: Annotated[Text, Field(min_length=1)] | None = None


class LabelClass(BaseModel):
    """One class in the taxonomy — and the ONLY place its tools and attributes are declared.

    A class may stand under another (`parent`), and what it does not say itself it takes from there: its tools, its
    attributes beside its own, whether it carries text and its meaning. So nothing asks a class for its own `tools` or
    `attributes` to judge a shape: `LabelOntology.offered` answers what holds. Its colour it never takes from there: a
    branch in one colour could not be told apart on a picture.

    `required` is EXPLICIT here, per class. A taxonomy is an ALLOWED set; being mandatory is a separate, per-class
    property, so adding a class never makes another one mandatory. None of the five researched products conflates
    them.
    """

    model_config = ConfigDict(extra="forbid")

    #: Unique over the whole ontology, whatever class it stands under: a label, a saved draft and a model's proposal name a
    #: class by this alone.
    name: Annotated[Text, Field(min_length=1, max_length=MAX_CLASS)]
    #: The class it stands under, by name; none at the top.
    parent: Text | None = None
    #: It only groups the classes under it: no label carries it.
    group: bool = False
    #: Rendered by the canvas and the sidebar. None: one of the app's own, by its place in the list.
    colour: Text | None = None
    #: What the class means and when to use it, in the words of whoever set the task: read beside the class wherever it is
    #: picked. Part of the item's captured copy, so a person labels by the meaning the item was sent under. Empty: its
    #: parent's, else none.
    meaning: Text = ""
    #: One item that shows it, or none.
    example: ClassExample | None = None
    #: Which primitives this class may be drawn with. Empty: its parent's, else any (an unconstrained class).
    tools: list[ShapeType] = Field(default_factory=list)
    #: This class's regions CARRY TRANSCRIBED TEXT (the row's `text` facet) — an OCR paragraph
    #: does, a detection box does not. It is neither a tool (a span INTO text is; this is text ON a region)
    #: nor an attribute (typed side-fields; this is the primary content column). Like `colour`,
    #: it configures the workspace rather than gating submit: the inspector offers transcription
    #: only where it is declared, once an ontology declares classes at all. None: as its parent does, else not.
    transcribe: bool | None = None
    #: Per-class typed fields, beside its parent's: one of the same name takes the place of the parent's.
    attributes: Sequence[OutputAttr] = Field(default_factory=list)
    #: At-least-once: a completed item must carry this class, or one under it, on some shape.
    required: bool = False

    @model_validator(mode="after")
    def _attribute_names_are_unique(self) -> LabelClass:
        seen = [a.name for a in self.attributes]
        dupes = sorted({n for n in seen if seen.count(n) > 1})
        if dupes:
            raise ValueError(f"class {self.name!r}: duplicate attribute names {dupes}")
        return self


class OfferedClass(BaseModel):
    """A class a label may carry, with what holds for it (`LabelOntology.offered`)."""

    name: str
    #: Empty: any.
    tools: Sequence[ShapeType]
    attributes: Sequence[OutputAttr]


class _Standing(BaseModel):
    """What an ontology's classes come to once each stands under the ones above it."""

    #: The class each stands under, by its name.
    parents: dict[str, str | None]
    offered: dict[str, OfferedClass]
    tools: list[ShapeType]
    allowed: frozenset[str]


class RelationClass(BaseModel):
    """A typed LINK between two annotations — the structure KIE and DocVQA cannot be expressed without.

    Key information extraction is a key→value linking problem, and document VQA binds a question to
    the region that answers it. Neither is a per-shape property, so no amount of attribute typing
    reaches them: `Shape` had no concept of pointing at another shape at all. Declaring the legal
    endpoints here means a link can be validated the same way a label is — against a closed set.
    """

    model_config = ConfigDict(extra="forbid")

    name: Annotated[Text, Field(min_length=1, max_length=MAX_PART)]
    #: Class names permitted at each end, each with every class under it. Empty = any declared class.
    from_classes: list[Text] = Field(default_factory=list)
    to_classes: list[Text] = Field(default_factory=list)
    #: A link is directed unless this says otherwise (key→value is directed; "same-entity" is not).
    directed: bool = True
    #: At-least-once: a completed item must carry at least one link of this kind.
    required: bool = False


class LabelOntology(BaseModel):
    """The whole task definition, as ONE object.

    There is no `enforce` boolean: a document-wide switch would let one flag void every declaration a project
    authored. The ontology IS the contract: an ontology with no classes constrains nothing, and every declaration
    that IS present is applied. Nothing is declared and ignored.

    It is not changed once made: what its classes come to is worked out at the first ask and kept (`_standing`), since a
    publish, a model's answer and a submit ask it again for every shape.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    #: A shared VOCABULARY, not an enforced type — align with Hugging Face pipeline ids by
    #: convention (`object-detection`, `document-question-answering`, `token-classification`, …).
    #: Free-form on purpose: a new task type must not require editing Python and a redeploy.
    kind: Annotated[Text, Field(max_length=64)] = ""
    #: One flat list, each class naming the one it stands under, held in the order it is shown in: a class, then what
    #: stands under it, siblings as they were listed (`_stand_as_a_tree`).
    #: Sequences, read-only to every reader, so the request ontology may narrow their items to its bounded classes.
    classes: Sequence[LabelClass] = Field(default_factory=list)
    relations: Sequence[RelationClass] = Field(default_factory=list)
    #: An ontology with classes refuses an EMPTY submission by default: every other rule is a
    #: per-shape test, so zero shapes satisfies them all vacuously — claim, submit, done, without
    #: drawing anything. A blank page is a real archival outcome, so it stays expressible; it just
    #: has to be declared rather than fallen into.
    allow_empty: bool = False

    @model_validator(mode="after")
    def _internally_consistent(self) -> LabelOntology:
        """The cross-checks whose ABSENCE was the original defect.

        Two objects could contradict each other because nothing looked at both. One object still
        can, unless something looks at all of it — so that happens here, at construction, and the
        create endpoint gets it for free.
        """
        names = [c.name for c in self.classes]
        dupes = sorted({n for n in names if names.count(n) > 1})
        if dupes:
            raise ValueError(f"duplicate class names {dupes}")

        self._stand_as_a_tree()
        declared = set(names)
        for relation in self.relations:
            unknown = sorted((set(relation.from_classes) | set(relation.to_classes)) - declared)
            if unknown:
                raise ValueError(f"relation {relation.name!r} references undeclared classes {unknown}")

        rel_names = [r.name for r in self.relations]
        rel_dupes = sorted({n for n in rel_names if rel_names.count(n) > 1})
        if rel_dupes:
            raise ValueError(f"duplicate relation names {rel_dupes}")
        return self

    def _stand_as_a_tree(self) -> None:
        """Refuse parents that make no tree of at most `MAX_LEVELS`, then put the classes in its order. What groups holds
        something, or it is a class nobody could ever label with."""
        held = {c.name: c for c in self.classes}
        under: dict[str | None, list[LabelClass]] = {}
        for klass in self.classes:
            if klass.parent is not None and klass.parent not in held:
                raise ValueError(f"class {klass.name!r} stands under {klass.parent!r}, which is not a class of this list")
            under.setdefault(klass.parent, []).append(klass)
        for klass in self.classes:
            above = [klass.name]
            parent = klass.parent
            while parent is not None:
                if parent in above:
                    raise ValueError(f"class {parent!r} stands under itself")
                above.append(parent)
                parent = held[parent].parent
            if len(above) > MAX_LEVELS:
                raise ValueError(f"class {klass.name!r} stands {len(above)} levels deep, and classes go {MAX_LEVELS} levels deep at most")
            if klass.group and klass.name not in under:
                raise ValueError(f"class {klass.name!r} only groups classes, and none stands under it")

        def walk(parent: str | None) -> Iterator[LabelClass]:
            for klass in under.get(parent, []):
                yield klass
                yield from walk(klass.name)

        # The one write there is, while the ontology is being made.
        self.__dict__["classes"] = list(walk(None))

    @property
    def constrains(self) -> bool:
        """True when this ontology says anything at all. Replaces the `enforce` flag."""
        return bool(self.classes or self.relations)

    def model_copy(self, *, update: Mapping[str, Any] | None = None, deep: bool = False) -> Self:
        """A copy works out its own standing: it may be given other classes."""
        copied = super().model_copy(update=update, deep=deep)
        copied.__dict__.pop("_standing", None)
        return copied

    @cached_property
    def _standing(self) -> _Standing:
        holds: dict[str | None, OfferedClass] = {}
        for klass in self.classes:
            # In tree order, so what holds above it is known.
            above = holds.get(klass.parent)
            attributes = {a.name: a for a in [*(above.attributes if above else []), *klass.attributes]}
            holds[klass.name] = OfferedClass(name=klass.name, tools=klass.tools or (above.tools if above else []), attributes=list(attributes.values()))
        offered = {klass.name: holds[klass.name] for klass in self.classes if not klass.group}
        any_tool = any(not c.tools for c in offered.values())
        tools = [] if any_tool else list(dict.fromkeys(tool for c in offered.values() for tool in c.tools))
        return _Standing(parents={c.name: c.parent for c in self.classes}, offered=offered, tools=tools, allowed=frozenset(tools))

    @property
    def offered(self) -> Mapping[str, OfferedClass]:
        """The classes a label may carry, by name in their order: all but those that only group. Each with the tools and
        the attributes that hold for it, its own or those of the classes above it."""
        return self._standing.offered

    @property
    def tools(self) -> Sequence[ShapeType]:
        """The union of the tools of every class a label may carry — DERIVED, so it cannot disagree with the taxonomy.

        An empty list means unconstrained: either such a class takes any, or there are no classes.
        """
        return self._standing.tools

    def path(self, label: str) -> list[str]:
        """The names from the top to the class ``label``; the label alone where the ontology names no such class."""
        parents = self._standing.parents
        names = [label]
        while (parent := parents.get(names[-1])) is not None:
            names.append(parent)
        return names[::-1]

    def branch(self, name: str) -> list[str]:
        """The class ``name`` and every class under it; the name alone where the ontology names no such class."""
        held = [name]
        for klass in self.classes:
            if klass.parent in held:
                held.append(klass.name)
        return held

    def only_groups(self, label: str | None) -> str | None:
        """Why no label may carry the class ``label``, with what to choose instead, or None: it only groups others."""
        offered = self.offered
        if label is None or label in offered or label not in self._standing.parents:
            return None
        return f"{label} only groups classes: choose one under it, such as {next(name for name in self.branch(label) if name in offered)}"

    @property
    def allowed_shapes(self) -> frozenset[str]:
        """The shape types the classes take; empty when they hold shapes to no type."""
        return self._standing.allowed

    def class_takes(self, label: str, shape_type: ShapeType) -> bool:
        """Whether a class carries ``label`` on a ``shape_type``: the ontology names no class, or the label is a class of
        its own that a label may carry and that takes the shape (one with no tools takes any)."""
        if not self.classes:
            return True
        klass = self.offered.get(label)
        return klass is not None and (not klass.tools or shape_type in klass.tools)

    def takes(self, label: str, shape_type: ShapeType) -> bool:
        """Whether an item of this ontology takes a proposed ``shape_type`` labelled ``label`` as it is: a shape type its
        classes take, under a class that carries it. What a model proposes outside it is a proposal the item cannot keep."""
        allowed = self.allowed_shapes
        return (not allowed or shape_type in allowed) and self.class_takes(label, shape_type)


#: What one ontology a request brings may hold. A stored ontology is read as it was written, so these bound only what
#: comes in: the request classes below are the stored ones with the bounds added, and Pydantic names the field past one.
MAX_COLOUR: Final = 32
MAX_CHOICES: Final = 256
MAX_CHOICE: Final = 128
MAX_RELATION_CLASSES: Final = 256
#: A meaning is read in the class picker, so it is a sentence or a few; what needs more is the project's instructions.
MAX_MEANING: Final = 1000


class OutputAttrIn(OutputAttr):
    """An attribute as a request declares it."""

    name: Annotated[Shown, Field(min_length=1, max_length=MAX_PART)]
    choices: list[Annotated[Text, Field(max_length=MAX_CHOICE)]] = Field(default_factory=list, max_length=MAX_CHOICES)


class ClassExampleIn(ClassExample):
    """A class's example as a request names it, held to what the doors that open an item take."""

    dataset: Annotated[Text, Field(min_length=1, max_length=MAX_NAME)]
    key: Annotated[Text, Field(min_length=1, max_length=MAX_UNIT_KEY)]
    table: Annotated[Text, Field(min_length=1, max_length=MAX_NAME)] | None = None


class LabelClassIn(LabelClass):
    """A class as a request declares it."""

    name: Annotated[Shown, Field(min_length=1, max_length=MAX_CLASS)]
    meaning: Annotated[Text, Field(max_length=MAX_MEANING)] = ""
    example: ClassExampleIn | None = None

    colour: Annotated[Text, Field(max_length=MAX_COLOUR)] | None = None
    attributes: list[OutputAttrIn] = Field(default_factory=list)


class RelationClassIn(RelationClass):
    """A relation as a request declares it."""

    name: Annotated[Shown, Field(min_length=1, max_length=MAX_PART)]
    from_classes: list[Text] = Field(default_factory=list, max_length=MAX_RELATION_CLASSES)
    to_classes: list[Text] = Field(default_factory=list, max_length=MAX_RELATION_CLASSES)


class RequestOntology(LabelOntology):
    """An ontology as a request brings it: the stored shape, held to the bounds of what comes in."""

    classes: list[LabelClassIn] = Field(default_factory=list)
    relations: list[RelationClassIn] = Field(default_factory=list)

    def stored(self) -> LabelOntology:
        """The ontology as the store keeps it."""
        return LabelOntology.model_validate(self.model_dump())


class ShapeLike(BaseModel):
    """The subset of `Shape` the validator reads.

    Declared structurally rather than importing `Shape`, so the ontology module stays free of the
    project models and can be exercised (and reused by the frontend's mirror) on its own.
    """

    model_config = ConfigDict(extra="ignore")

    shape_id: str = ""
    shape_type: str = ""
    label: str | None = None
    attributes: dict[str, str] = Field(default_factory=dict)
    #: The textual facet — set only on a text SPAN. See `_span_violation`.
    text: str | None = None
    parent_id: str | None = None
    char_start: int | None = None
    char_end: int | None = None
    #: The temporal facet, in its media's units (a frame, a sample) — a region of a recording or a keyframe of a video.
    #: See `_time_violation`.
    time_start: int | None = None
    time_end: int | None = None
    time_base: TimeBase | None = None


class LinkLike(BaseModel):
    """One directed link between two shapes, as submitted."""

    model_config = ConfigDict(extra="ignore")

    name: str = ""
    from_shape: str = ""
    to_shape: str = ""


def _span_violation(shapes: list[ShapeLike]) -> str | None:
    """A text SPAN must name a real parent and land inside its text.

    A `text` shape is not necessarily a span. It is also how a free-standing text annotation is
    expressed — a DocVQA question someone typed IS the text, not a range into something else — and
    demanding a parent from every `text` shape breaks a shape the model has always allowed (caught by
    the DocVQA test, not by review). So span-ness is DECLARED: a `parent_id`, a character range, or
    both. Declare either and all of it must be coherent; declare neither and this is ordinary text.

    Checked rather than trusted because a span is the one shape whose coordinates mean nothing on
    their own: `(12, 40)` is only a span if some other row's text is at least 40 characters long. A
    span past the end of its parent, or pointing at a parent not in the submission, publishes a range
    nothing can resolve — and unlike a bad box, nobody can SEE it is wrong by looking at the page.
    """
    by_id = {s.shape_id: s for s in shapes}
    for shape in shapes:
        if shape.shape_type != "text":
            continue
        declares = shape.parent_id is not None or shape.char_start is not None or shape.char_end is not None
        if not declares:
            continue
        if not shape.parent_id:
            return f"text span {shape.shape_id} declares a character range but names no parent — a span is a range INTO another annotation's text"
        parent = by_id.get(shape.parent_id)
        if parent is None:
            return f"text span {shape.shape_id} points at {shape.parent_id!r}, which is not in this submission"
        start, end = shape.char_start, shape.char_end
        if start is None or end is None:
            return f"text span {shape.shape_id} has no character range"
        if start < 0 or end <= start:
            return f"text span {shape.shape_id} has an empty or reversed range ({start}, {end})"
        if end > len(parent.text or ""):
            return f"text span {shape.shape_id} ends at {end}, past the end of {shape.parent_id} ({len(parent.text or '')} characters)"
    return None


def _time_violation(shapes: list[ShapeLike]) -> str | None:
    """A shape's time is two units of its media in their time base, not before the media's start, its end not before
    its start.

    The save door refuses such times, but a submission is also built from an import and from a draft another path
    wrote, and a reversed stretch publishes a region no player can seek to."""
    for shape in shapes:
        timed = (shape.time_start, shape.time_end, shape.time_base)
        if any(t is not None for t in timed) and any(t is None for t in timed):
            return f"shape {shape.shape_id} has a time without its units or their time base ({shape.time_start}, {shape.time_end}, {shape.time_base})"
        if shape.time_start is None or shape.time_end is None:
            continue
        if shape.time_start < 0 or shape.time_end < 0:
            return f"shape {shape.shape_id} has a time that is not a moment of the media ({shape.time_start}, {shape.time_end})"
        if shape.time_end < shape.time_start:
            return f"shape {shape.shape_id} ends at unit {shape.time_end}, before it starts at {shape.time_start}"
    return None


#: The shapes that stand for a region of the item, and so must say what they are once the ontology names classes. A
#: `text` shape is one only when it is a span (`_is_span`): a free-standing text (a typed question, a document's text)
#: is its own content.
_REGION_SHAPES = frozenset({"bbox", "polygon", "mask", "keypoint", "polyline", "segment"})

#: How many shapes or items a refusal names before it says how many more there are.
NAMED_IN_A_REFUSAL = 10


def _any_of(words: Sequence[str]) -> str:
    return words[0] if len(words) == 1 else f"{', '.join(words[:-1])} or {words[-1]}"


def unmarked_kinds(ontology: LabelOntology) -> list[MediaKind]:
    """The kinds of media no class of ``ontology`` can mark. A class of any shape marks every kind, and an ontology that
    names no class holds an item to none."""
    return [kind for kind, marks in MARKS_OF.items() if ontology.tools and not marks & set(ontology.tools)]


def unmarkable(ontology: LabelOntology, items: Mapping[MediaKind, tuple[int, Sequence[str]]]) -> str | None:
    """Why some of ``items``, how many of each kind of media there are and what the first of them are called, could never
    be labelled under ``ontology``, or None: they are of kinds no class can mark. Every such kind is named, with what would
    mark it."""
    stuck = [(kind, *items[kind]) for kind in unmarked_kinds(ontology) if kind in items]
    if not stuck:
        return None
    named = [
        f"{_ONE_OF[kind]} ({', '.join(names[:NAMED_IN_A_REFUSAL])}{f' and {count - NAMED_IN_A_REFUSAL} more' if count > NAMED_IN_A_REFUSAL else ''})"
        for kind, count, names in stuck
    ]
    needs = [f"{_ONE_OF[kind]} needs a class marked as {_any_of([_SHAPE_NAMES[t] for t in _SHAPE_NAMES if t in MARKS_OF[kind]])}" for kind, *_ in stuck]
    marked = _any_of([_SHAPE_NAMES[t] for t in ontology.tools])
    return f"the classes are marked as {marked}, which cannot mark {_any_of(named)}. A{'; '.join(needs)[1:]}"


def _is_span(shape: ShapeLike) -> bool:
    """A `text` shape that ranges into another's text: a mark on the item, where a free-standing text is its content."""
    return shape.shape_type == "text" and bool(shape.parent_id)


#: A whole number as an attribute holds it: digits and a sign. The canvas holds a value to the same
#: (`#lib/canvas/classes.ts`, `attributeFault`), which Python's own `int` would not (`1_000`, digits of other scripts).
_WHOLE_NUMBER: Final = re.compile(r"\s*[+-]?[0-9]+\s*", re.ASCII)


def _unlabelled(ontology: LabelOntology, shapes: list[ShapeLike]) -> str | None:
    """A completed item whose ontology names classes carries a class on every region and every text span it marks.

    Drawing before choosing a class is a normal state of a draft, and an import may carry unclassed regions for someone
    to classify (`membership_violation` lets both through); a SUBMISSION is the claim that the item is done, and a region
    with no class publishes a row no reader can use. Every offending shape is named, so the canvas can point at them.
    """
    if not ontology.classes:
        return None
    ids = [s.shape_id for s in shapes if (s.shape_type in _REGION_SHAPES or _is_span(s)) and not s.label]
    if not ids:
        return None
    named = ", ".join(ids[:NAMED_IN_A_REFUSAL])
    more = f" and {len(ids) - NAMED_IN_A_REFUSAL} more" if len(ids) > NAMED_IN_A_REFUSAL else ""
    return (
        f"{counted(len(ids), 'shape')} {'carries' if len(ids) == 1 else 'carry'} no class: {named}{more}; this task's classes are {', '.join(ontology.offered)}"
    )


def membership_violation(ontology: LabelOntology, shapes: list[ShapeLike]) -> str | None:
    """Is every shape a legal MEMBER of the taxonomy? The first violation, or None.

    The half of the output contract that asks "does this annotation belong to the declared
    vocabulary" — closed label set, the tools a class permits, and the types its attributes declare.
    Deliberately NOT the other half, which asks "is this submission complete" (every required class
    present, every required relation drawn).

    Split out because IMPORT needs exactly this half and must not have the other. An import is
    partial, unreviewed work by definition — refusing it because a required class has not been
    annotated yet would refuse the very thing importing is for, and the completeness rules still run
    at submit where they mean something.

    Shared rather than reimplemented so the two stages cannot drift: a membership rule that import
    applied more loosely than submit would accept labels at the door that are refused later, which
    is a worse failure than refusing them up front.
    """
    if not ontology.constrains:
        return None

    offered = ontology.offered

    for shape in shapes:
        # THE CLOSED SET. This is the check that could not exist before: the taxonomy was never
        # carried onto the task, so the one property a class list is FOR — that a label is a member
        # of it — went unenforced, and `label="asdf"` published.
        if (grouping := ontology.only_groups(shape.label)) is not None:
            return f"{grouping} — shape {shape.shape_id}"
        if shape.label is not None and shape.label != "" and shape.label not in offered:
            known = f"is not one of this project's classes ({', '.join(offered)})" if offered else "is no class of this project, which has none to label with"
            return f"{shape.label!r} {known} — shape {shape.shape_id}"

        klass = offered.get(shape.label or "")
        if klass is None:
            continue

        if klass.tools and shape.shape_type not in klass.tools:
            marked = _any_of([_SHAPE_NAMES[tool] for tool in _SHAPE_NAMES if tool in klass.tools])
            return f"class {klass.name!r} is marked as {marked} — shape {shape.shape_id} is {_shape_name(shape.shape_type)}"

        # A class that DECLARES attributes closes the set — an undeclared name is a vocabulary
        # violation, same stance as `extra="forbid"` on the models: a typo'd `ordr` accepted
        # silently would publish beside a "requires attribute 'order'" refusal, and nothing
        # anywhere would say the two are the same mistake. A class declaring NO attributes stays
        # unconstrained, mirroring how empty `tools` means any tool.
        if klass.attributes:
            declared_attrs = {a.name for a in klass.attributes}
            for name in shape.attributes:
                if name not in declared_attrs:
                    return f"attribute {name!r} is none of those class {klass.name!r} has ({', '.join(sorted(declared_attrs))}) — shape {shape.shape_id}"

        for attr in klass.attributes:
            value = shape.attributes.get(attr.name)
            if value is None or value == "":
                # `required` governs PRESENCE ONLY. The type rules below apply to whatever is
                # actually there — an optional `enum` still declares a closed set.
                if attr.required:
                    return f"class {klass.name!r} requires attribute {attr.name!r} — shape {shape.shape_id} lacks it"
                continue
            if attr.type == "int":
                if not _WHOLE_NUMBER.fullmatch(value):
                    return f"attribute {attr.name!r} must be an integer — shape {shape.shape_id} carries {value!r}"
            elif attr.type == "bool":
                if value.lower() not in {"true", "false", "1", "0"}:
                    return f"attribute {attr.name!r} must be a boolean — shape {shape.shape_id} carries {value!r}"
            elif attr.type == "enum" and value not in attr.choices:
                return f"attribute {attr.name!r} must be one of {', '.join(attr.choices)} — shape {shape.shape_id} carries {value!r}"
    return None


def validate_against_ontology(
    ontology: LabelOntology,
    shapes: list[ShapeLike],
    links: list[LinkLike] | None = None,
) -> str | None:
    """The output contract as ONE pure function: the first violation, or None.

    Pure and shared so the store's refusal and any test speak the same words. Violations NAME the
    rule and the offender — a 409 nobody can act on is not enforcement.

    Order matters: the emptiness rule runs first because every rule after it is a per-shape or
    per-link test that zero shapes satisfies vacuously.
    """
    if not ontology.constrains:
        return None

    links = links or []

    if not shapes and not ontology.allow_empty:
        return "nothing is labeled on it, and this project takes no item without a label"

    membership = membership_violation(ontology, shapes)
    if membership is not None:
        return membership

    span_problem = _span_violation(shapes)
    if span_problem is not None:
        return span_problem

    time_problem = _time_violation(shapes)
    if time_problem is not None:
        return time_problem

    unlabelled = _unlabelled(ontology, shapes)
    if unlabelled is not None:
        return unlabelled

    # A label is one of its class and of every class above it.
    present = {name for label in {s.label for s in shapes if s.label} for name in ontology.path(label)}
    missing = [c.name for c in ontology.classes if c.required and c.name not in present]
    if missing:
        return f"nothing is labeled {' and '.join(map(repr, missing))}, which this project requires"

    by_id = {s.shape_id: s for s in shapes}
    for link in links:
        rel = next((r for r in ontology.relations if r.name == link.name), None)
        if rel is None:
            known = f"this project's are {', '.join(r.name for r in ontology.relations)}" if ontology.relations else "this project has none"
            return f"relation {link.name!r} is not declared — {known}"
        for end, shape_id in (("from", link.from_shape), ("to", link.to_shape)):
            if shape_id not in by_id:
                return f"relation {rel.name!r} points at unknown shape {shape_id!r} ({end})"
        allowed_from, allowed_to = ([name for end in ends for name in ontology.branch(end)] for ends in (rel.from_classes, rel.to_classes))
        src, dst = by_id[link.from_shape], by_id[link.to_shape]
        if allowed_from and src.label not in allowed_from:
            return f"relation {rel.name!r} allows {', '.join(allowed_from)} at its source — shape {src.shape_id} is {src.label!r}"
        if allowed_to and dst.label not in allowed_to:
            return f"relation {rel.name!r} allows {', '.join(allowed_to)} at its target — shape {dst.shape_id} is {dst.label!r}"

    linked = {link.name for link in links}
    missing_rels = [r.name for r in ontology.relations if r.required and r.name not in linked]
    if missing_rels:
        return f"the relation {' and '.join(map(repr, missing_rels))} is not drawn, which this project requires"
    return None
