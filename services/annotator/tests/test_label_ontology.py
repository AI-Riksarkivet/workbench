"""The unified labeling ontology — one object that cannot contradict itself.

The model this replaces was two objects (`label_schema` + `template`) that no code path
cross-checked. These tests pin the properties that absence cost us: a taxonomy that is actually
closed, a tool restriction that cannot disagree with the classes it constrains, and relations —
without which KIE and DocVQA are not expressible at all, at any level of attribute typing.
"""

from __future__ import annotations

import re

import pytest

from annotator.projects.ontology import (
    LabelClass,
    LabelOntology,
    LinkLike,
    OutputAttr,
    RelationClass,
    ShapeLike,
    membership_violation,
    validate_against_ontology,
)
from workbench.media_time import TimeBase


def _shape(shape_id: str = "s1", shape_type: str = "bbox", label: str | None = None, **attrs: str) -> ShapeLike:
    return ShapeLike(shape_id=shape_id, shape_type=shape_type, label=label, attributes=dict(attrs))


# ── the contradiction the two-object model allowed ────────────────────────────────────────────────


def test_tools_are_DERIVED_from_the_taxonomy_so_they_cannot_disagree() -> None:
    """The old model let you pick `Shape kind = polygon` AND `Task type = bbox-detection`, creating a
    project whose taxonomy said polygon and whose enforcement refused every polygon. Here `tools` is
    a property of the classes, so there is no second place for it to disagree with."""
    ontology = LabelOntology(
        classes=[
            LabelClass(name="region", tools=["polygon"]),
            LabelClass(name="stamp", tools=["bbox"]),
        ]
    )
    assert ontology.tools == ["polygon", "bbox"]


# ── the closed set: the one property a class list exists for ──────────────────────────────────────


def test_a_label_outside_the_taxonomy_is_refused() -> None:
    """Structurally impossible before: the send capture copied the template onto the task and NOT the
    taxonomy, so the class list was not even in scope where enforcement ran. `label='asdf'` published."""
    ontology = LabelOntology(classes=[LabelClass(name="portrait")])
    violation = validate_against_ontology(ontology, [_shape(label="asdf")])
    assert violation is not None
    assert "asdf" in violation and "portrait" in violation


def test_an_unlabelled_region_or_span_is_a_member_but_blocks_a_submission_naming_it() -> None:
    """Drawing before choosing a class is a normal state of a draft (an import passes it); a submission claims the item
    is done, so every region and every text span still without a class is refused, by id. The text a span ranges over
    is the item's own content, not a mark, and takes no class."""
    ontology = LabelOntology(classes=[LabelClass(name="portrait")])
    shapes = [
        _shape("a", label=None),
        _shape("b", label="portrait"),
        _shape("c", shape_type="segment", label=None),
        ShapeLike(shape_id="doc", shape_type="text", text="Gustav Vasa was crowned"),
        ShapeLike(shape_id="d", shape_type="text", parent_id="doc", char_start=0, char_end=6),
    ]
    assert membership_violation(ontology, shapes) is None
    assert validate_against_ontology(ontology, shapes) == "3 shapes carry no class: a, c, d; this task's classes are portrait"


#: A 48 kHz recording's time base.
PER_SAMPLE = TimeBase(num=1, den=48_000)


@pytest.mark.parametrize(
    ("time_start", "time_end", "time_base", "message"),
    [
        pytest.param(9, 3, PER_SAMPLE, "shape s1 ends at unit 3, before it starts at 9", id="reversed"),
        pytest.param(-1, 3, PER_SAMPLE, "shape s1 has a time that is not a moment of the media (-1, 3)", id="before-the-media"),
        pytest.param(1, 3, None, "shape s1 has a time without its units or their time base (1, 3, None)", id="without-its-time-base"),
    ],
)
def test_an_impossible_stretch_of_time_blocks_a_submission(time_start: int, time_end: int, time_base: TimeBase | None, message: str) -> None:
    """A region of a recording is a stretch of its media: one that runs backwards, off the media or in no time base is no
    region."""
    ontology = LabelOntology(kind="segments", classes=[LabelClass(name="speech", tools=["segment"])])
    shape = ShapeLike(shape_id="s1", shape_type="segment", label="speech", time_start=time_start, time_end=time_end, time_base=time_base)
    assert validate_against_ontology(ontology, [shape]) == message


# ── required is per class, and explicit ───────────────────────────────────────────────────────────


def test_required_is_per_class_and_never_derived_from_the_class_list() -> None:
    """The create dialog used to set `required_labels` to EVERY class name, so adding a third class
    silently made all three mandatory on every item. Being mandatory is now its own per-class flag."""
    ontology = LabelOntology(classes=[LabelClass(name="portrait", required=True), LabelClass(name="seal")])
    assert validate_against_ontology(ontology, [_shape(label="portrait")]) is None

    violation = validate_against_ontology(ontology, [_shape(label="seal")])
    assert violation is not None and "portrait" in violation


def test_a_blank_page_stays_expressible_when_declared() -> None:
    ontology = LabelOntology(classes=[LabelClass(name="portrait")], allow_empty=True)
    assert validate_against_ontology(ontology, []) is None


# ── attributes belong to a class ──────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("attr", "value", "needle"),
    [
        (OutputAttr(name="order", type="int"), "third", "must be an integer"),
        (OutputAttr(name="order", type="int"), "1_000", "must be an integer"),
        (OutputAttr(name="q", type="enum", choices=["yes", "no"]), "maybe", "must be one of"),
        (OutputAttr(name="ok", type="bool"), "perhaps", "must be a boolean"),
    ],
)
def test_a_present_attribute_is_typed_even_when_optional(attr: OutputAttr, value: str, needle: str) -> None:
    """`required` governs PRESENCE only — a declared type applies to whatever is actually there."""
    ontology = LabelOntology(classes=[LabelClass(name="c", attributes=[attr])])
    violation = validate_against_ontology(ontology, [_shape(label="c", **{attr.name: value})])
    assert violation is not None and needle in violation
    assert validate_against_ontology(ontology, [_shape(label="c")]) is None


def test_choices_on_a_non_enum_is_refused_at_construction() -> None:
    """Declaring a closed set on a field that will never check it advertises a contract nothing applies."""
    with pytest.raises(ValueError, match="choices"):
        OutputAttr(name="x", type="free", choices=["a"])
    with pytest.raises(ValueError, match="choices"):
        OutputAttr(name="x", type="enum")


# ── relations: KIE and DocVQA, which were previously inexpressible ────────────────────────────────


def _kie() -> LabelOntology:
    """Key information extraction: the task is the LINK, not the boxes."""
    return LabelOntology(
        kind="token-classification",
        classes=[LabelClass(name="key", tools=["bbox"]), LabelClass(name="value", tools=["bbox"])],
        relations=[RelationClass(name="key-value", from_classes=["key"], to_classes=["value"], required=True)],
    )


def test_a_link_to_an_unknown_shape_is_refused() -> None:
    ontology = _kie()
    shapes = [_shape("k1", label="key"), _shape("v1", label="value")]
    violation = validate_against_ontology(ontology, shapes, [LinkLike(name="key-value", from_shape="k1", to_shape="ghost")])
    assert violation is not None and "ghost" in violation


def test_an_undeclared_relation_is_refused() -> None:
    ontology = _kie()
    shapes = [_shape("k1", label="key"), _shape("v1", label="value")]
    violation = validate_against_ontology(ontology, shapes, [LinkLike(name="invented", from_shape="k1", to_shape="v1")])
    assert violation is not None and "invented" in violation


def test_DocVQA_binds_a_question_to_the_region_that_answers_it() -> None:
    ontology = LabelOntology(
        kind="document-question-answering",
        classes=[
            LabelClass(name="question", tools=["text"], attributes=[OutputAttr(name="text", required=True)]),
            LabelClass(name="answer", tools=["bbox"]),
        ],
        relations=[RelationClass(name="answers", from_classes=["answer"], to_classes=["question"], required=True)],
    )
    shapes = [
        _shape("q1", shape_type="text", label="question", text="Vem avkunnade domen?"),
        _shape("a1", shape_type="bbox", label="answer"),
    ]
    assert validate_against_ontology(ontology, shapes, [LinkLike(name="answers", from_shape="a1", to_shape="q1")]) is None


# ── the ontology polices itself at construction ───────────────────────────────────────────────────


def test_duplicate_class_names_are_refused() -> None:
    with pytest.raises(ValueError, match="duplicate class names"):
        LabelOntology(classes=[LabelClass(name="a"), LabelClass(name="a")])


@pytest.mark.parametrize(
    ("classes", "says"),
    [
        pytest.param([LabelClass(name="memo", parent="letter")], "class 'memo' stands under 'letter', which is not a class of this list", id="no-such-parent"),
        pytest.param([LabelClass(name="a", parent="b"), LabelClass(name="b", parent="a")], "class 'a' stands under itself", id="above-itself"),
        pytest.param(
            [LabelClass(name=str(n), parent=str(n - 1) if n > 1 else None) for n in range(1, 7)],
            "class '6' stands 6 levels deep, and classes go 5 levels deep at most",
            id="a-sixth-level",
        ),
        pytest.param([LabelClass(name="letter", group=True)], "class 'letter' only groups classes, and none stands under it", id="groups-nothing"),
    ],
)
def test_classes_that_make_no_tree_are_refused_by_name(classes: list[LabelClass], says: str) -> None:
    with pytest.raises(ValueError, match=re.escape(says)):
        LabelOntology(classes=classes)


#: Three levels: what each says of itself, and what it takes from above.
BRANCHES = LabelOntology(
    classes=[
        LabelClass(name="Private letter", parent="Letter", attributes=[OutputAttr(name="hand", type="int")]),
        LabelClass(name="Document", group=True, tools=["bbox"], attributes=[OutputAttr(name="hand"), OutputAttr(name="lang", required=True)]),
        LabelClass(name="Seal", tools=["polygon"]),
        LabelClass(name="Letter", parent="Document", required=True),
        LabelClass(name="Official letter", parent="Letter", tools=["mask"]),
    ],
    relations=[RelationClass(name="seals", from_classes=["Seal"], to_classes=["Letter"])],
)


def test_a_class_is_held_to_what_the_classes_above_it_say_but_for_what_it_says_itself() -> None:
    assert [c.name for c in BRANCHES.classes] == ["Document", "Letter", "Private letter", "Official letter", "Seal"], "not in the tree's order"
    assert BRANCHES.tools == ["bbox", "mask", "polygon"]
    private = _shape(label="Private letter", lang="sv", hand="2")
    assert validate_against_ontology(BRANCHES, [private]) is None, "a label under Letter does not meet Letter's being required"
    assert [
        validate_against_ontology(BRANCHES, [shape])
        for shape in (
            _shape(label="Private letter", shape_type="polygon", lang="sv"),
            _shape(label="Private letter", hand="2"),
            _shape(label="Private letter", lang="sv", hand="left"),
            _shape(label="Official letter", lang="sv"),
            _shape(label="Seal", shape_type="polygon"),
        )
    ] == [
        "class 'Private letter' is marked as Rectangle — shape s1 is Polygon",
        "class 'Private letter' requires attribute 'lang' — shape s1 lacks it",
        "attribute 'hand' must be an integer — shape s1 carries 'left'",
        "class 'Official letter' is marked as Mask — shape s1 is Rectangle",
        "nothing is labeled 'Letter', which this project requires",
    ]


def test_what_the_classes_come_to_is_worked_out_once_and_again_for_a_copy_with_others() -> None:
    ontology = LabelOntology(classes=[LabelClass(name="letter"), LabelClass(name="page", parent="letter", tools=["bbox"])])
    held = ontology.offered

    copied = ontology.model_copy(update={"classes": [LabelClass(name="page")]})

    assert ontology.offered is held, "worked out again for every shape asked of"
    assert (ontology.path("page"), copied.path("page"), list(copied.offered)) == (["letter", "page"], ["page"], ["page"])
    assert LabelOntology.model_validate(ontology.model_dump()) == ontology, "what was worked out is no part of the ontology"


def test_a_relation_that_names_a_class_takes_what_stands_under_it() -> None:
    shapes = [_shape("seal", "polygon", "Seal"), _shape("letter", label="Private letter", lang="sv")]
    assert validate_against_ontology(BRANCHES, shapes, [LinkLike(name="seals", from_shape="seal", to_shape="letter")]) is None
    wrong = validate_against_ontology(BRANCHES, shapes, [LinkLike(name="seals", from_shape="letter", to_shape="seal")])
    assert wrong == "relation 'seals' allows Seal at its source — shape letter is 'Private letter'"


def test_duplicate_attribute_names_within_a_class_are_refused() -> None:
    with pytest.raises(ValueError, match="duplicate attribute"):
        LabelClass(name="c", attributes=[OutputAttr(name="x"), OutputAttr(name="x")])


def test_transcribe_does_not_gate_submit() -> None:
    """Like `colour`, `transcribe` CONFIGURES the workspace; it is not a submit rule. A declared
    transcription class with no text on its shape must still pass — refusing it would make every
    partially transcribed page unsubmittable, which is not what the declaration means."""
    ontology = LabelOntology(classes=[LabelClass(name="paragraph", tools=["bbox"], transcribe=True)])
    assert validate_against_ontology(ontology, [_shape(label="paragraph")]) is None


# ── carried over from test_task_templates.py, whose subject this model replaced ────────────────────
#
# `TaskTemplate` is gone, but three of its properties are properties of the REPLACEMENT and would
# have been silently lost with the file. They are re-pinned here against the ontology.


def test_a_REQUIRED_attribute_that_is_absent_is_refused() -> None:
    """`required` is the half of attribute typing the optional-path test cannot reach: an absent
    optional field is fine, an absent required one is the whole point of declaring it."""
    ontology = LabelOntology(classes=[LabelClass(name="c", attributes=[OutputAttr(name="note", required=True)])])

    violation = validate_against_ontology(ontology, [_shape(label="c")])
    assert violation is not None and "note" in violation

    # An empty string is ABSENT, not a value — otherwise a required free-text field is satisfied by
    # having been touched, which is what "required" is supposed to prevent.
    assert validate_against_ontology(ontology, [_shape(label="c", note="")]) is not None
    assert validate_against_ontology(ontology, [_shape(label="c", note="seen")]) is None


def test_a_mistyped_key_is_REFUSED_not_dropped() -> None:
    """The adversarial audit's finding, re-pinned on the object that inherited it.

    Under pydantic's default an unknown key is dropped, so `enforced` (for `enforce`) created a 201
    with enforcement silently off — a contract advertised and never applied. `enforce` no longer
    exists, but every enforcement-bearing field here still defaults PERMISSIVE, so the same typo
    class still costs a constraint. `extra="forbid"` is what makes it an error instead of a shrug,
    and it is only load-bearing while something checks it.
    """
    with pytest.raises(ValueError, match="requird"):
        LabelClass.model_validate({"name": "stamp", "requird": True})
    with pytest.raises(ValueError, match="require"):
        OutputAttr.model_validate({"name": "order", "type": "int", "require": True})
    with pytest.raises(ValueError, match="klasses"):
        LabelOntology.model_validate({"kind": "object-detection", "klasses": []})
    with pytest.raises(ValueError, match="directd"):
        RelationClass.model_validate({"name": "answers", "directd": False})


# ── text spans: the shape whose coordinates mean nothing on their own ──────────────────────────────
#
# A `text` shape may be a range INTO another annotation's text — token-classification, and the value
# half of KIE on transcribed text. `(12, 40)` is only a span if some other row's text is at least 40
# characters long, so unlike a bad box nobody can SEE that a bad span is wrong by looking at the
# page. That is why it is checked rather than trusted.


def _span(shape_id: str, parent: str | None, start: int | None, end: int | None) -> ShapeLike:
    return ShapeLike(shape_id=shape_id, shape_type="text", label="entity", parent_id=parent, char_start=start, char_end=end)


def _line(shape_id: str, text: str) -> ShapeLike:
    return ShapeLike(shape_id=shape_id, shape_type="bbox", label="line", text=text)


SPAN_ONTOLOGY = LabelOntology(
    kind="token-classification",
    classes=[LabelClass(name="line", tools=["bbox"]), LabelClass(name="entity", tools=["text"])],
)


def test_a_spans_offsets_are_code_points_so_a_character_outside_the_BMP_counts_once() -> None:
    """The wire's unit is the code point (the canvas converts from the browser's UTF-16 at its edge): after one astral
    character (a fraktur initial, two UTF-16 units) the last word's code-point range lands inside its parent, and the
    UTF-16 range a browser would measure runs one past the end."""
    text = "Brev till 𝔄nna i Visby"
    shapes = [_line("l1", text), _span("s1", "l1", len(text) - 5, len(text))]
    shifted = [_line("l1", text), _span("s1", "l1", len(text) - 4, len(text) + 1)]
    assert text[len(text) - 5 :] == "Visby"
    assert validate_against_ontology(SPAN_ONTOLOGY, shapes) is None
    assert validate_against_ontology(SPAN_ONTOLOGY, shifted) == f"text span s1 ends at {len(text) + 1}, past the end of l1 ({len(text)} characters)"


def test_a_RANGE_with_no_parent_is_refused() -> None:
    """A range with nothing to be a range OF."""
    violation = validate_against_ontology(SPAN_ONTOLOGY, [_span("s1", None, 0, 5)])
    assert violation is not None and "no parent" in violation


def test_a_span_pointing_at_a_parent_NOT_in_the_submission_is_refused() -> None:
    """The orphan case — the same class of dangling reference as a link to a deleted shape."""
    violation = validate_against_ontology(SPAN_ONTOLOGY, [_span("s1", "gone", 0, 5)])
    assert violation is not None and "gone" in violation


@pytest.mark.parametrize(("start", "end"), [(5, 5), (-1, 4)])
def test_an_empty_or_reversed_range_is_refused(start: int, end: int) -> None:
    shapes = [_line("l1", "Gustav Vasa"), _span("s1", "l1", start, end)]
    violation = validate_against_ontology(SPAN_ONTOLOGY, shapes)
    assert violation is not None and ("empty or reversed" in violation or "past the end" in violation)


def test_a_span_with_no_range_at_all_is_refused() -> None:
    shapes = [_line("l1", "Gustav Vasa"), _span("s1", "l1", None, None)]
    violation = validate_against_ontology(SPAN_ONTOLOGY, shapes)
    assert violation is not None and "character range" in violation


def test_an_UNDECLARED_attribute_name_is_refused_when_the_class_declares_any() -> None:
    """A typo'd attribute name (`ordr` for `order`) used to pass silently — accepted, published,
    with the required-`order` refusal as the only symptom, and nothing saying the two were the same
    mistake. A class that declares attributes closes the set; one that declares none stays
    unconstrained, mirroring how empty `tools` means any tool."""
    ontology = LabelOntology(
        classes=[
            LabelClass(name="paragraph", attributes=[OutputAttr(name="order", type="int")]),
            LabelClass(name="stamp"),
        ]
    )

    violation = validate_against_ontology(ontology, [_shape(label="paragraph", ordr="2")])
    assert violation is not None and "ordr" in violation and "order" in violation

    # Declared names still pass; a class with NO declared attributes accepts anything.
    assert validate_against_ontology(ontology, [_shape(label="paragraph", order="2")]) is None
    assert validate_against_ontology(ontology, [_shape(label="stamp", anything="goes")]) is None


@pytest.mark.parametrize(
    ("ontology", "shapes", "links", "said"),
    [
        (
            LabelOntology(relations=[RelationClass(name="next")]),
            [_shape(label="asdf")],
            [],
            "'asdf' is no class of this project, which has none to label with — shape s1",
        ),
        (
            LabelOntology(classes=[LabelClass(name="Seal"), LabelClass(name="Letter")]),
            [_shape(label="asdf")],
            [],
            "'asdf' is not one of this project's classes (Seal, Letter) — shape s1",
        ),
        (
            LabelOntology(classes=[LabelClass(name="Seal")]),
            [_shape(label="Seal")],
            [LinkLike(name="next", from_shape="s1", to_shape="s1")],
            "relation 'next' is not declared — this project has none",
        ),
        (
            LabelOntology(classes=[LabelClass(name=name, required=name != "Seal") for name in ("Seal", "Letter", "Map")]),
            [_shape(label="Seal")],
            [],
            "nothing is labeled 'Letter' and 'Map', which this project requires",
        ),
        (
            LabelOntology(classes=[LabelClass(name="Seal")], relations=[RelationClass(name="next", required=True)]),
            [_shape(label="Seal")],
            [],
            "the relation 'next' is not drawn, which this project requires",
        ),
    ],
    ids=["no-class-at-all", "another-class", "no-relation-at-all", "required-classes", "required-relation"],
)
def test_a_refusal_says_what_the_project_has_and_what_is_missing(ontology: LabelOntology, shapes: list[ShapeLike], links: list[LinkLike], said: str) -> None:
    assert validate_against_ontology(ontology, shapes, links) == said
