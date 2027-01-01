"""Publish → the lakehouse: `DESIGN-annotation-projects.md` §7, as executable contract.

The publish decision is pure, so these can be exhaustive about the two things that would be expensive
to discover in a cluster: work reaching the lakehouse that should not have, and provenance that is
wrong or missing once it is there.

The sharpest case is `skipped`, and it cuts BOTH ways. It is terminal, so the project actor allows
the publish — but its draft shapes must not land (an annotator drew them, then decided the item did
not belong), *and* it must still leave one sentinel row, or the project's decisions are incomplete on
the record and a consumer cannot build an exclusion set. "No shapes" and "no row" are different
claims and only one of them is true.
"""

from __future__ import annotations

import itertools
import json
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from hypothesis import given
from hypothesis import strategies as st

from annotator.projects.label_format import LABEL_FORMAT_VERSION
from annotator.projects.models import AnnotationProject, Draft, Link, Shape, Task, TaskState, Transition
from annotator.projects.ontology import LabelClass, LabelOntology
from annotator.projects.publish import (
    NO_SHAPE,
    PUBLISHED_COLUMNS,
    ROW_OVERHEAD_BYTES,
    BatchRows,
    PublishRefusal,
    row_bytes,
    table_metadata,
)
from tests.published import Whole, planned


NOW = datetime(2026, 7, 28, 12, 0, tzinfo=UTC)
PUBLISH_ID = "pub-1"


def _project(**kw: Any) -> AnnotationProject:
    base: dict[str, Any] = {
        "project_id": "p1",
        "tenant": "acme",
        "slug": "vasa-portraits",
        "review_required": True,
        "ontology": LabelOntology(classes=[LabelClass(name="ship"), LabelClass(name="person")]),
    }
    base.update(kw)
    return AnnotationProject.model_validate(base)


def _task(task_id: str, state: TaskState, **kw: Any) -> Task:
    base: dict[str, Any] = {
        "task_id": task_id,
        "project_id": "p1",
        "state": state,
        "source": {"kind": "chunks", "keys": [f"key/{task_id}"], "where": "transcripts_v2"},
        "media": {"kind": "image", "image_url": f"s3://b/{task_id}.jpg"},
    }
    if state is TaskState.ACCEPTED:
        base.setdefault("submitted_by", "gina")
        base.setdefault("submitted_at", NOW)
        base.setdefault("reviewed_by", "carol")
        base.setdefault("reviewed_at", NOW)
        base.setdefault("review_action", "accepted")
    base.update(kw)
    return Task.model_validate(base)


def _draft(task_id: str, n: int, author: str = "gina") -> Draft:
    return Draft(
        format_version=LABEL_FORMAT_VERSION,
        task_id=task_id,
        project_id="p1",
        author=author,
        shapes=[Shape(shape_type="bbox", x=float(i), y=0.0, width=1.0, height=1.0, label="ship") for i in range(n)],
        revision=1,
    )


def _plan(pairs: list[tuple[Task, Draft | None]], project: AnnotationProject | None = None, *, batch_bytes: int = 16 * 1024 * 1024) -> Whole:
    return planned(project or _project(), pairs, publish_id=PUBLISH_ID, published_at=NOW, batch_bytes=batch_bytes)


# --------------------------------------------------------------------------------------------------
# What lands — §7.1
# --------------------------------------------------------------------------------------------------


def test_a_skipped_task_contributes_a_sentinel_row_and_none_of_its_shapes() -> None:
    """Both halves of the rule at once. The draft exists and holds five shapes; none may land, and
    exactly one sentinel must, or the project's decisions are incomplete on the record."""
    plan = _plan([(_task("t0", TaskState.SKIPPED), _draft("t0", 5))])

    assert len(plan.rows) == 1, "a skipped task's draft shapes reached the lakehouse"
    row = plan.rows[0]
    assert row["shape_type"] == NO_SHAPE
    assert row["task_outcome"] == "skipped"
    assert row["annotation_id"] == ""
    assert plan.shape_count == 0, "a sentinel was counted as a label"
    assert plan.skipped_count == 1


def test_a_shape_a_person_turned_down_is_not_published_and_neither_is_a_link_to_it() -> None:
    draft = _draft("t0", 2)
    kept, turned_down = draft.shapes
    turned_down.status, turned_down.source, turned_down.model_version, turned_down.confidence = "rejected", "model:detector", "v1", 0.4
    draft.links = [Link(name="beside", from_shape=kept.shape_id, to_shape=turned_down.shape_id)]

    plan = _plan([(_task("t0", TaskState.ACCEPTED), draft)])

    assert [(row["annotation_id"], row["links"]) for row in plan.rows] == [(kept.shape_id, "[]")]
    assert plan.shape_count == 1


def test_shape_count_excludes_sentinels_so_a_dataset_is_not_overstated() -> None:
    """Counting sentinels as labels would inflate every published dataset by its skip rate."""
    plan = _plan(
        [
            (_task("t0", TaskState.ACCEPTED), _draft("t0", 2)),
            (_task("t1", TaskState.SKIPPED), _draft("t1", 9)),
            (_task("t2", TaskState.SKIPPED), None),
        ]
    )
    assert plan.shape_count == 2
    assert len(plan.rows) == 4  # 2 shapes + 2 sentinels
    assert plan.accepted_count == 1 and plan.skipped_count == 2


@pytest.mark.parametrize("state", [TaskState.CLAIMED])
def test_a_non_terminal_task_refuses_the_publish_loudly(state: TaskState) -> None:
    """The project actor's precondition already refused this, so reaching here is a programming
    error. Skipping it quietly would publish a partial dataset that looks complete."""
    with pytest.raises(PublishRefusal, match="neither accepted nor skipped"):
        _plan([(_task("t0", state), _draft("t0", 1))])


def test_every_row_carries_exactly_the_published_schema_columns() -> None:
    """A row dict and the Arrow schema the workflow builds must not drift — a missing key becomes a
    null column and an extra key an unexpected-field error, both at write time in a cluster."""
    plan = _plan([(_task("t0", TaskState.ACCEPTED), _draft("t0", 1)), (_task("t1", TaskState.SKIPPED), None)])
    for row in plan.rows:
        assert tuple(row.keys()) == PUBLISHED_COLUMNS


# --------------------------------------------------------------------------------------------------
# Whose names travel with it
# --------------------------------------------------------------------------------------------------


def test_row_provenance_comes_from_the_task_not_the_payload() -> None:
    """The shape payload is client-supplied; `annotated_by` must not be."""
    draft = _draft("t0", 1)
    draft.shapes[0].attributes = {"annotated_by": "mallory"}

    row = _plan([(_task("t0", TaskState.ACCEPTED, submitted_by="gina", reviewed_by="carol"), draft)]).rows[0]

    assert row["annotated_by"] == "gina", "a client-supplied field overwrote server-recorded provenance"
    assert row["reviewed_by"] == "carol"
    assert row["review_action"] == "accepted"
    assert json.loads(row["attributes"]) == {"annotated_by": "mallory"}, "the client's claim belongs in attributes, not in provenance"


def _trail(*steps: tuple[int, str, TaskState]) -> list[Transition]:
    """A task's trail: each step's seconds after `NOW`, its event and the state it led to, from the state before it."""
    before = [TaskState.UNASSIGNED, *(to for _, _, to in steps)]
    return [
        Transition(at=NOW + timedelta(seconds=at), by="gina", event=event, from_state=was, to_state=to)
        for was, (at, event, to) in zip(before, steps, strict=False)
    ]


def test_an_items_lead_time_is_how_long_it_was_held_to_be_labelled_added_over_its_claims() -> None:
    """Neither the time nobody held it nor the time it was in review counts. A trail that shed its oldest steps no longer
    holds every claim, so the item's time is not known, rather than less than it was."""
    held, review, open_ = TaskState.CLAIMED, TaskState.IN_REVIEW, TaskState.UNASSIGNED
    sent_back, accepted, skipped = TaskState.CHANGES_REQUESTED, TaskState.ACCEPTED, TaskState.SKIPPED
    once = _trail((0, "claim", held), (40, "save_draft", held), (90, "submit", review), (500, "accept", accepted))
    given_back = _trail((0, "claim", held), (30, "release", open_), (1000, "claim", held), (1060, "submit", accepted))
    worked_again = _trail(
        (0, "claim", held),
        (60, "submit", review),
        (600, "request_changes", sent_back),
        (700, "claim", held),
        (720, "submit", review),
        (900, "accept", accepted),
    )
    lapsed = _trail((0, "claim", held), (1800, "lease_expired", open_), (5000, "assign", held), (5010, "skip", skipped))

    plan = _plan(
        [
            (_task("once", accepted, transitions=once), _draft("once", 1)),
            (_task("given-back", accepted, transitions=given_back), _draft("given-back", 1)),
            (_task("worked-again", accepted, transitions=worked_again), _draft("worked-again", 1)),
            (_task("lapsed", skipped, transitions=lapsed), None),
            (_task("shed", accepted, transitions=once, transitions_dropped=1), _draft("shed", 1)),
        ]
    )

    assert {row["task_id"]: row["lead_time_seconds"] for row in plan.rows} == {
        "once": 90,
        "given-back": 90,
        "worked-again": 80,
        "lapsed": 1810,
        "shed": None,
    }


def test_the_reviewer_who_fixed_the_labels_is_not_credited_with_them() -> None:
    """Under `fix_and_accept` the reviewer saves the draft last, so its author is no witness to who annotated the item."""
    task = _task("t0", TaskState.ACCEPTED, submitted_by="gina", reviewed_by="carol", review_action="fix_and_accept")
    (row,) = _plan([(task, _draft("t0", 1, author="carol"))]).rows

    assert (row["annotated_by"], row["reviewed_by"], row["review_action"]) == ("gina", "carol", "fix_and_accept")


def test_an_accepted_task_with_no_submitter_refuses_the_publish() -> None:
    """Anonymous provenance in the lakehouse is worse than no publish: once written it is
    indistinguishable from the real thing."""
    with pytest.raises(PublishRefusal, match="Nobody is recorded as having submitted the item"):
        _plan([(_task("t0", TaskState.ACCEPTED, submitted_by=None), _draft("t0", 1))])


def test_a_waived_review_writes_empty_string_not_null() -> None:
    """§7.1: `reviewed_by` is '' when review was waived. The column then says "no reviewer" — a fact —
    rather than "unknown", which is not what happened."""
    task = _task("t0", TaskState.ACCEPTED, reviewed_by=None, reviewed_at=None, review_action=None)
    row = _plan([(task, _draft("t0", 1))]).rows[0]

    assert row["reviewed_by"] == ""
    assert row["review_action"] == NO_SHAPE


def test_a_replayed_publish_produces_an_identical_plan() -> None:
    """The workflow replays this activity after a crash. Two replays that differ would read as two
    provenances for one publish — so everything derived is sorted, and nothing is timestamped here."""
    pairs = [
        (_task("t1", TaskState.ACCEPTED, submitted_by="zoe"), _draft("t1", 2)),
        (_task("t0", TaskState.ACCEPTED, submitted_by="gina"), _draft("t0", 1)),
        (_task("t2", TaskState.SKIPPED), None),
    ]
    first, second = _plan(list(pairs)), _plan(list(pairs))

    assert first.rows == second.rows


# --------------------------------------------------------------------------------------------------
# Table properties — §7.1
# --------------------------------------------------------------------------------------------------


def test_table_metadata_is_strings_naming_the_ontology_and_how_many_rows_make_the_table_whole() -> None:
    """Schema metadata is a string map, so the numbers are rendered here; `annotation.row_count` is how a pipeline tells
    a whole publish from one whose later batches are not committed yet, the classes are the project's tree in its
    order, the ontology says what shape of labels it holds, and `annotation.format_version` which label format its rows are."""
    project = _project(
        ontology=LabelOntology(
            kind="reading-order",
            classes=[LabelClass(name="tug", parent="ship"), LabelClass(name="ship", colour="#aa0000", group=True), LabelClass(name="person")],
        )
    )
    plan = _plan([(_task("t0", TaskState.ACCEPTED), _draft("t0", 2)), (_task("t1", TaskState.SKIPPED), None)], project, batch_bytes=1)

    metadata = table_metadata(project, plan)

    assert {key: metadata[key] for key in metadata if key not in ("annotation.project_id", "annotation.publish_id")} == {
        "annotation.task_count": "2",
        "annotation.accepted_count": "1",
        "annotation.skipped_count": "1",
        "annotation.row_count": "3",
        "annotation.batch_count": "3",
        "annotation.review_required": "true",
        "annotation.classes": '[{"name":"ship","colour":"#aa0000","parent":null,"group":true},'
        '{"name":"tug","colour":null,"parent":"ship","group":false},{"name":"person","colour":null,"parent":null,"group":false}]',
        "annotation.task_kind": "reading-order",
        "annotation.format_version": "5",
    }


#: Items as the batch cut reads them: each the texts of its labels, any length and any number, so a row may cost more than a
#: whole budget on its own and an item more than several.
_items = st.lists(st.lists(st.text(max_size=300), max_size=5), max_size=15)


@st.composite
def _cuts(draw: st.DrawFn) -> tuple[list[tuple[Task, Draft | None]], int]:
    """Items and a byte budget: any, or one the first rows fill exactly, the boundary a cut is decided at."""
    pairs: list[tuple[Task, Draft | None]] = []
    for n, texts in enumerate(draw(_items)):
        draft = _draft(f"t{n:02d}", len(texts))
        for shape, text in zip(draft.shapes, texts, strict=True):
            shape.text = text
        pairs.append((_task(f"t{n:02d}", TaskState.ACCEPTED), draft))
    costs = [row_bytes(row) for row in _plan(pairs).rows]
    filled = [sum(costs[:n]) for n in range(1, len(costs) + 1)]
    exact = [st.sampled_from(filled)] if filled else []
    return pairs, draw(st.one_of(st.integers(min_value=1, max_value=8 * ROW_OVERHEAD_BYTES), *exact))


@given(cut=_cuts())
def test_every_row_is_in_exactly_one_batch_in_order_and_each_batch_is_within_the_budget_or_one_row(cut: tuple[list[tuple[Task, Draft | None]], int]) -> None:
    pairs, budget = cut

    whole = _plan(pairs, batch_bytes=budget)

    bounds = [(batch.start, batch.end) for batch in whole.batches]
    assert bounds[0][0] == 0 and bounds[-1][1] == len(whole.rows) == whole.row_count, bounds
    assert all(end == next_start for (_, end), (next_start, _) in itertools.pairwise(bounds)), bounds
    for start, end in bounds:
        assert end > start or not whole.rows, bounds
        # A row past the budget on its own is a batch of its own; every other batch is within it.
        assert end - start == 1 or sum(row_bytes(row) for row in whole.rows[start:end]) <= budget, (start, end)


@given(cut=_cuts())
def test_a_batch_ends_only_where_the_next_row_would_take_it_past_the_budget(cut: tuple[list[tuple[Task, Draft | None]], int]) -> None:
    """The pair of the partition above: a cut of one row a batch, or one that stops short, fails here."""
    pairs, budget = cut

    whole = _plan(pairs, batch_bytes=budget)

    for batch in whole.batches[:-1]:
        assert sum(row_bytes(row) for row in whole.rows[batch.start : batch.end + 1]) > budget, (batch.start, batch.end)


@given(cut=_cuts())
def test_a_batch_read_from_its_first_item_on_holds_the_rows_planned_for_it_and_no_others(cut: tuple[list[tuple[Task, Draft | None]], int]) -> None:
    pairs, budget = cut
    whole = _plan(pairs, batch_bytes=budget)

    for batch in whole.batches:
        rows = BatchRows(_project(), batch, publish_id=PUBLISH_ID, published_at=NOW)
        for task, draft in pairs:
            if task.task_id >= batch.first_task:
                rows.take(task, draft)
        assert rows.table({}).column("annotation_id").to_pylist() == [row["annotation_id"] for row in whole.rows[batch.start : batch.end]]


# --------------------------------------------------------------------------------------------------
# The Arrow contract — §7.1
# --------------------------------------------------------------------------------------------------


def test_the_plan_converts_to_arrow_under_the_declared_schema_with_what_a_pipeline_trains_on() -> None:
    """The real proof of the row contract: a wrong TYPE (a str where a float32 is declared, a naive datetime where a
    tz-aware one is) otherwise surfaces as an opaque conversion error at write time in a cluster. And each row says, with
    no workbench to ask, which item it labels (every key and the table's identity), where its shape came from (a model
    apart from its name and version), and who stands behind it."""
    import pyarrow as pa

    from annotator.projects.publish import PUBLISHED_LABELS_SCHEMA

    made, kept = datetime(2026, 7, 27, 9, 0, tzinfo=UTC), datetime(2026, 7, 27, 10, 0, tzinfo=UTC)
    draft = Draft(
        format_version=LABEL_FORMAT_VERSION,
        task_id="t0",
        project_id="p1",
        author="gina",
        shapes=[
            Shape(
                shape_id="drawn",
                shape_type="bbox",
                x=1,
                y=2,
                width=3,
                height=4,
                label="ship",
                source="human",
                reviewer="gina",
                created_at=made,
                updated_at=made,
            ),
            Shape(
                shape_id="kept",
                shape_type="bbox",
                label="person",
                source="model:detector",
                model_version="v7",
                confidence=0.9,
                reviewer="carol",
                created_at=made,
                updated_at=kept,
            ),
            # Suggested when the item was sent, and taken by a person.
            Shape(shape_id="taken", shape_type="tag", label="ship", source="bulk", reviewer="gina", created_at=made, updated_at=made),
        ],
    )
    source = {"kind": "chunks", "keys": ["doc-1", "page-3"], "where": "lake~acme$media", "table": "lake~acme$media$pages", "table_uuid": "u-pages"}
    auto_shape = Shape(
        shape_id="auto", shape_type="bbox", label="ship", source="model:detector", model_version="v7", confidence=0.97, reviewer="gina",
        auto_accepted=True, created_at=made, updated_at=made,
    )  # fmt: skip
    auto_draft = Draft(format_version=LABEL_FORMAT_VERSION, task_id="t3", project_id="p1", author="gina", shapes=[auto_shape])
    auto = {"at": made, "asked_by": "gina", "threshold": 0.95, "sample_rate": 0.01, "draw": 0.5, "checked": False, "shape_ids": ["auto"]}
    plan = _plan(
        [
            (_task("t0", TaskState.ACCEPTED, source=source | {"dataset_version": 24}), draft),
            (_task("t1", TaskState.SKIPPED), _draft("t1", 4)),
            (_task("t2", TaskState.ACCEPTED, reviewed_by=None, reviewed_at=None, review_action=None), None),
            # Accepted by its model with no person and drawn for no check (ADR 0031): nobody submitted it.
            (_task("t3", TaskState.ACCEPTED, submitted_by=None, reviewed_by=None, reviewed_at=None, review_action=None, auto_acceptance=auto), auto_draft),
        ]
    )

    table = pa.Table.from_pylist(plan.rows, schema=PUBLISHED_LABELS_SCHEMA)

    assert table.schema == PUBLISHED_LABELS_SCHEMA
    columns = (
        "annotation_id",
        "item_keys",
        "item_table_uuid",
        "source",
        "model_id",
        "model_version",
        "accepted_by",
        "accepted_kind",
        "auto_threshold",
        "auto_checked",
        "created_at",
        "updated_at",
    )
    assert [tuple(row[c] for c in columns) for row in table.select(list(columns)).to_pylist()] == [
        ("drawn", ["doc-1", "page-3"], "u-pages", "human", None, None, "gina", "person", None, None, made, made),
        ("kept", ["doc-1", "page-3"], "u-pages", "model", "detector", "v7", "carol", "person", None, None, made, kept),
        ("taken", ["doc-1", "page-3"], "u-pages", "bulk", None, None, "gina", "person", None, None, made, made),
        ("", ["key/t1"], None, "", None, None, "", None, None, None, None, None),
        ("", ["key/t2"], None, "", None, None, "", None, None, None, None, None),
        ("auto", ["key/t3"], None, "model", "detector", "v7", "model:detector", "model-auto", pytest.approx(0.95), False, made, made),
    ]
    # t1 was SKIPPED from a claim and so has no submitter at all — '' rather than null, because "nobody submitted this"
    # is a fact, and a null would be readable as "unknown", which is a different and false claim. So was t3, which its
    # model accepted.
    assert table.column("annotated_by").to_pylist() == ["gina", "gina", "gina", "", "gina", ""]
    assert table.column("reviewed_by").to_pylist()[-1] == "", "a waived review must be '' in Arrow too, not null"


# --------------------------------------------------------------------------------------------------
# The inputs (the lineage READ edges) — captured at send, never fabricated
# --------------------------------------------------------------------------------------------------


def _pin_task(task_id: str, table: str | None, version: int | None, where: str | None = None) -> Task:
    """A task whose send stamped ``table`` (the server's) and kept ``version`` of it; ``where`` is the dataset sent."""
    return Task(
        task_id=task_id,
        project_id="p1",
        state=TaskState.ACCEPTED,
        submitted_by="gina",
        source={"kind": "chunks", "keys": [task_id], "where": where or table, "table": table, "dataset_version": version},
        media={"kind": "image"},
    )


PAGES, OTHER, SURVEY = "lake~acme$media$pages", "lake~acme$media$other", "archive~field$survey$chunks"


@pytest.mark.parametrize(
    ("specs", "tables", "uncaptured", "outside"),
    [
        pytest.param([(PAGES, 24), (PAGES, 24)], [(PAGES, 24)], 0, 0, id="one-table-one-version"),
        pytest.param([(PAGES, 25), (PAGES, 24), (OTHER, 3)], [(OTHER, 3), (PAGES, 24), (PAGES, 25)], 0, 0, id="every-table-and-version"),
        pytest.param([(None, None), (PAGES, 24)], [(PAGES, 24)], 1, 0, id="an-item-that-names-no-table"),
        pytest.param([(PAGES, None)], [], 1, 0, id="a-version-not-captured"),
        pytest.param([(SURVEY, 3), (PAGES, 24)], [(PAGES, 24)], 0, 1, id="a-table-outside-the-lakehouse"),
    ],
)
def test_publish_inputs_name_every_captured_lakehouse_table_version_and_count_the_rest(
    specs: list[tuple[str | None, int | None]], tables: list[tuple[str, int]], uncaptured: int, outside: int
) -> None:
    from annotator.projects.publish import publish_inputs

    project = AnnotationProject(project_id="p1", tenant="acme", slug="vasa")
    pairs = [(_pin_task(f"t{i}", table, v, where="lake~acme$notes" if table is None else None), None) for i, (table, v) in enumerate(specs)]
    plan = planned(project, pairs, publish_id="tok", published_at=NOW)

    inputs = publish_inputs(plan, "lake")

    assert (inputs.tables, inputs.uncaptured, inputs.outside) == (tables, uncaptured, outside)


def test_every_published_row_names_the_table_and_version_its_item_was_read_from_of_any_source() -> None:
    """The lineage inputs name only the lakehouse's tables, so the rows are where an item of another source, and every
    item alike, says which table at which version it was read from; an item whose send captured none says nothing."""
    project = AnnotationProject(project_id="p1", tenant="acme", slug="vasa")
    pairs = [(_pin_task("t0", SURVEY, 3), None), (_pin_task("t1", PAGES, 24), None), (_pin_task("t2", None, None, where="lake~acme$notes"), None)]

    plan = planned(project, pairs, publish_id="tok", published_at=NOW)

    assert [(row["item_table"], row["item_table_version"]) for row in plan.rows] == [(SURVEY, 3), (PAGES, 24), (None, None)]


# --------------------------------------------------------------------------------------------------
# Consensus v1 — adjudication in the publish (a stale pick refuses)
# --------------------------------------------------------------------------------------------------


def _replica_task(task_id: str, replica_of: str, labels: list[str]) -> tuple[Task, Draft]:
    task = Task(
        task_id=task_id,
        project_id="p1",
        state=TaskState.ACCEPTED,
        submitted_by=f"annotator-{task_id}",
        replica_of=replica_of,
        source={"kind": "chunks", "keys": ["k1"]},
        media={"kind": "image"},
    )
    draft = Draft(
        format_version=LABEL_FORMAT_VERSION,
        task_id=task_id,
        project_id="p1",
        author=f"annotator-{task_id}",
        shapes=[Shape(shape_type="bbox", x=1, y=1, width=2, height=2, label=lbl) for lbl in labels],
    )
    return task, draft


def _adjudicated_project(**picks: str) -> AnnotationProject:
    return AnnotationProject(
        project_id="p1",
        tenant="acme",
        slug="vasa",
        consensus_n=2,
        adjudications={g: {"task_id": t, "by": "meg", "at": NOW} for g, t in picks.items()},
    )


def test_a_pick_naming_a_no_longer_accepted_replica_refuses_the_publish() -> None:
    """The group was adjudicated, then the winner was reopened and skipped. Publishing anyway would
    record a canonical pick outside the accepted set — refused, never dropped."""
    project = _adjudicated_project(g1="g1-r1")
    skipped_task, _ = _replica_task("g1-r1", "g1", [])
    skipped_task = skipped_task.model_copy(update={"state": TaskState.SKIPPED})
    pairs = [(skipped_task, None), _replica_task("g1-r2", "g1", ["ship"])]

    with pytest.raises(PublishRefusal, match="Pick the best copy again"):
        planned(project, pairs, publish_id="tok", published_at=NOW)


def test_a_pick_for_a_group_absent_from_the_publish_refuses() -> None:
    project = _adjudicated_project(g9="g9-r1")
    pairs = [_replica_task("g1-r1", "g1", ["ship"]), _replica_task("g1-r2", "g1", ["ship"])]

    with pytest.raises(PublishRefusal, match="Pick the best copy again"):
        planned(project, pairs, publish_id="tok", published_at=NOW)


def test_a_pick_naming_another_groups_member_refuses_the_publish() -> None:
    """The audit's membership hole: `g1-r1-r2` is a member of group `g1-r1`, but every string
    check on `g1` passes it. Membership is judged by `replica_of` — the authoritative grouping."""
    project = _adjudicated_project(g1="g1-r1-r2")
    pairs = [
        _replica_task("g1-r1", "g1", ["ship"]),
        _replica_task("g1-r2", "g1", ["ship"]),
        _replica_task("g1-r1-r1", "g1-r1", ["boat"]),
        _replica_task("g1-r1-r2", "g1-r1", ["boat"]),
    ]

    with pytest.raises(PublishRefusal, match="Pick the best copy again"):
        planned(project, pairs, publish_id="tok", published_at=NOW)


# --------------------------------------------------------------------------------------------------
# The textual facet + relations publish — §9.2 (validated at submit, previously dropped here)
# --------------------------------------------------------------------------------------------------


def test_a_span_publishes_its_anchor_not_just_its_substring() -> None:
    """A published NER dataset without parent_id/offsets is substrings a trainer cannot use."""
    import json

    from annotator.projects.models import Link

    draft = Draft(
        format_version=LABEL_FORMAT_VERSION,
        task_id="t0",
        project_id="p1",
        author="gina",
        shapes=[
            Shape(shape_id="line", shape_type="text", text="Gustaf Eriksson Vasa", label="line"),
            Shape(shape_id="span", shape_type="text", label="person", parent_id="line", char_start=0, char_end=20),
        ],
        links=[Link(name="mentions", from_shape="span", to_shape="line")],
        revision=1,
    )
    plan = _plan([(_task("t0", TaskState.ACCEPTED), draft)])

    rows = {r["annotation_id"]: r for r in plan.rows}
    span = rows["span"]
    assert span["parent_id"] == "line"
    assert (span["char_start"], span["char_end"]) == (0, 20)
    # The edge leaves the span row, addressed by annotation_id; the line row carries none.
    assert json.loads(span["links"]) == [{"name": "mentions", "to": "line"}]
    assert json.loads(rows["line"]["links"]) == []
