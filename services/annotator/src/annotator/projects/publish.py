"""Publish → the lakehouse: which annotations land, in what shape, and whose names travel with them.

The publish DECISION. Deliberately pure — no
store, no Lance, no catalog client — so the rules that would be expensive to get wrong in a cluster
are testable exhaustively here. **The annotator never writes Lance directly**; the publish saga
takes this plan and posts it through the catalog, which is what seeds FGA ownership and emits the
`CREATE` RunEvent.

Three rules carry the weight:

1. **Only an `accepted` task contributes SHAPES.** `skipped` is terminal, so it satisfies the publish
   precondition and the `publish` transition correctly allows it — but a skipped task can still
   hold a draft, because the annotator drew shapes and only then decided the item did not belong.
   Terminal-therefore-publishable is the trap.
2. **A skipped task still contributes ONE SENTINEL ROW** (`shape_type="none"`,
   `task_outcome="skipped"`, §7.1). Dropping it entirely would be the opposite error: the project's
   *decisions* would be incomplete on the record and a consumer could not build an exclusion set.
   "No shapes" and "no row" are different claims, and only one of them is true.
3. **Attribution comes from the task, never from the payload.** `submitted_by` / `reviewed_by` are
   written by the store's transition from the OIDC-verified subject. The draft's `author` records who last SAVED,
   which under `fix_and_accept` is the reviewer, so it says nothing of who labeled the item and is not published.

Provenance rides the rows: they carry `annotated_by` / `reviewed_by`, so a consumer answers "who annotated
this row" with no graph query. The publish names its run (the publish id) and every input its items captured in the
catalog Context, and the catalog commits both with the table and records the derivation edges.
"""

from __future__ import annotations

import itertools
import json
import logging
from collections import defaultdict
from collections.abc import Iterator
from datetime import datetime
from typing import Any, Final, Literal

import pyarrow as pa
from pydantic import BaseModel, Field

from annotator.item_time import in_item_base
from annotator.projects.label_format import class_type, format_metadata, mask_type
from annotator.projects.models import MODEL_SOURCE, AnnotationProject, Draft, Link, PublishBatch, PublishInputs, Shape, Task, TaskState, labels_of
from workbench.arrow_ipc import encode_arrow_stream
from workbench.published_labels import (
    ACCEPTED_COUNT_KEY,
    CLASSES_KEY,
    NO_SHAPE,
    PROJECT_ID_KEY,
    PUBLISH_ID_KEY,
    ROW_COUNT_KEY,
    TASK_COUNT_KEY,
    PublishedClass,
    classes_said,
)
from workbench.source_names import SOURCE_SEPARATOR


logger = logging.getLogger(__name__)


#: The only state that contributes SHAPES. Every other terminal state contributes a sentinel row.
_SHAPES_FROM: Final[frozenset[TaskState]] = frozenset({TaskState.ACCEPTED})

#: How many of a published table's items were skipped, in its schema's metadata beside the counts pipelines read.
SKIPPED_COUNT_KEY: Final = "annotation.skipped_count"

#: What `accepted_kind` says: a label a person stands behind, or a model's proposal accepted with no person by the
#: project's automatic acceptance (ADR 0031, `Shape.auto_accepted`; `docs/PUBLISHED-LABELS.md`).
type AcceptedKind = Literal["person", "model-auto"]
PERSON: Final[AcceptedKind] = "person"
MODEL_AUTO: Final[AcceptedKind] = "model-auto"

#: The published table's Arrow schema (§7.1) — the DATA CONTRACT, and the reason a publish can create
#: a correctly-typed table even when a project published nothing but skip sentinels. Without an
#: explicit schema, `pa.Table.from_pylist` infers from the rows, so an all-sentinel publish would
#: produce null-typed columns and a consumer's `x > 0.5` would fail against a table that is supposed
#: to have the same shape as every other publish.
#:
#: `polygon` is a list of float32 rather than a JSON string because it is the one repeated numeric
#: field a training consumer reads per row. `attributes` IS a JSON string — it is arbitrary
#: user-defined keys, which Arrow cannot type without freezing the taxonomy.
PUBLISHED_LABELS_SCHEMA: Final[pa.Schema] = pa.schema(
    [
        # provenance of the project (never a join key into the corpus)
        ("project_id", pa.string()),
        ("project_slug", pa.string()),
        ("publish_id", pa.string()),
        ("task_id", pa.string()),
        ("task_outcome", pa.string()),  # accepted | skipped
        # the send capture — informational strings, copied at send time
        ("item_source_kind", pa.string()),
        ("item_dataset", pa.string()),
        # Every key the send named for the item, in its order: the row of `item_table` (or the unit inside it) the labels
        # belong to, as the dataset's own key columns name it.
        ("item_keys", pa.list_(pa.string())),
        # The table the item's row was read from (`<source>~<id>`, any source the item came from) and the version the
        # sender saw, as the send recorded and checked them (`ItemSource.table`, `dataset_version`); null where the
        # send captured none. Only a lakehouse's are also the publish's lineage inputs (`publish_inputs`), so these
        # columns are where a source outside the lakehouse is named at all.
        ("item_table", pa.string()),
        ("item_table_version", pa.int64()),
        # The lakehouse's identity of `item_table` (DescribeTable's `sjobod.uuid`) as the send read it: a table made again
        # under the same name does not share it. Null for a source that gives no identity.
        ("item_table_uuid", pa.string()),
        # the label
        ("annotation_id", pa.string()),
        ("shape_type", pa.string()),  # bbox|polygon|mask|segment|tag|text|none
        ("x", pa.float32()),
        ("y", pa.float32()),
        ("width", pa.float32()),
        ("height", pa.float32()),
        ("rotation", pa.float32()),
        ("polygon", pa.list_(pa.float32())),
        # When, on a recording or a film (`docs/PUBLISHED-LABELS.md` § Time): the label's first and last unit, a frame of
        # the film or a sample of the recording, counted from 0, and its item's time base, one unit being
        # `time_base_num / time_base_den` seconds. Per row, since one table holds the labels of films and recordings of
        # every rate a project sent; null on a row with no time.
        ("time_start", pa.int64()),
        ("time_end", pa.int64()),
        ("time_base_num", pa.int32()),
        ("time_base_den", pa.int32()),
        # A brush mask: its run lengths, COCO's, column-major, in pycocotools' compressed string (label format 4,
        # `annotator.projects.masks`), over a picture of `mask_height` rows and `mask_width` columns laid over the row's
        # box; `pycocotools.mask.decode` reads it with those two as its size (`docs/PUBLISHED-LABELS.md` § Masks).
        ("mask", mask_type()),
        ("mask_height", pa.int32()),
        ("mask_width", pa.int32()),
        # The class, a dictionary of its names (`annotator.projects.label_format.class_type`).
        ("label", class_type()),
        # The class and every class it stands under, by name from the top, in the ontology its item was sent under: null
        # where the row has no label. A plain list of strings, so `array_has(label_path, 'Letter')` finds a whole branch
        # and a reader may index it (Lance's LABEL_LIST; `docs/PUBLISHED-LABELS.md` § Class).
        ("label_path", pa.list_(pa.string())),
        ("text", pa.string()),
        # The TEXTUAL facet — a span INTO another published row's `text` (token classification,
        # the value half of KIE). Published with its anchors: substrings without them are not a dataset a trainer can
        # consume. `parent_id` addresses the row by annotation_id.
        ("parent_id", pa.string()),
        ("char_start", pa.int32()),
        ("char_end", pa.int32()),
        # The ontology declares per-class attributes with REAL types (free/int/enum/bool), enforces
        # them at submit and publishes them, so they are published as JSON a consumer can filter on: `pa.json_()` makes
        # `json_get_int(attributes, 'order') > 3` a Lance filter.
        #
        # Verified end to end: the extension type survives Arrow IPC (the hop to
        # the catalog, which is what actually writes Lance here) and `lance.write_dataset` preserves
        # it. `_json_attributes` already emits `{}` rather than "" for a shapeless row, which matters
        # because an empty string is not valid JSON.
        ("attributes", pa.json_()),
        # This row's OUTGOING relations — `[{"name", "to"}]`, `to` an annotation_id in the same
        # publish. Drawn links were validated at submit (endpoint classes, required relations) and
        # then dropped here — KIE/DocQA structure that had been enforced never reached a consumer.
        # JSON like `attributes`: an edge list is user-shaped, and `json_get_*` makes it queryable.
        ("links", pa.json_()),
        ("group", pa.string()),
        ("difficult", pa.bool_()),
        # who made it — server-stamped, never client-claimed
        ("source", pa.string()),  # human | model | bulk | import | propagated; '' on a sentinel
        ("model_id", pa.string()),  # the model a `model` row came from, as the deployment's endpoint names it
        ("model_version", pa.string()),
        ("confidence", pa.float32()),
        # Who stands behind the label: the person who drew it or last changed it, or who kept a model's proposal.
        ("accepted_by", pa.string()),
        # `person`, or `model-auto` for a model's proposal accepted with no person (`docs/PUBLISHED-LABELS.md`).
        ("accepted_kind", pa.string()),
        # For a `model-auto` label: the score threshold the project's automatic acceptance held it to, and whether the item
        # was drawn for a person's check, who then upheld it (`reviewed_by`); null on every other row.
        ("auto_threshold", pa.float32()),
        ("auto_checked", pa.bool_()),
        ("created_at", pa.timestamp("us", tz="UTC")),
        ("updated_at", pa.timestamp("us", tz="UTC")),
        ("annotated_by", pa.string()),
        ("annotated_at", pa.timestamp("us", tz="UTC")),
        ("reviewed_by", pa.string()),  # '' when review_required = False
        ("reviewed_at", pa.timestamp("us", tz="UTC")),
        ("review_action", pa.string()),  # accepted | fix_and_accept | none
        # How long the item was held to be labelled, its claims added up (`_lead_time`); null where its trail no longer
        # holds them all.
        ("lead_time_seconds", pa.float32()),
        ("published_at", pa.timestamp("us", tz="UTC")),
    ]
)

#: DERIVED from the schema, never written twice. A hand-maintained second list is a second truth, and
#: the failure it produces — a row dict whose keys no longer match the Arrow schema — surfaces as an
#: opaque conversion error at write time in a cluster rather than as a test failure here.
PUBLISHED_COLUMNS: Final[tuple[str, ...]] = tuple(PUBLISHED_LABELS_SCHEMA.names)


class PublishRefusal(ValueError):
    """A publish that must not proceed. Raised rather than returning a partial plan — a publish that
    silently drops rows is worse than one that stops and says why. Its words are read by a person; the ids they leave out
    are in the log."""


def item_named(task: Task) -> str:
    """The item as a refusal names it: its keys, as its dataset's tables hold them."""
    return " / ".join(task.source.keys)[:120]


def _refused(reason: str, found: str) -> PublishRefusal:
    """``reason`` for the person, what was ``found`` for the log."""
    logger.warning("the project's labels cannot be written: %s", found)
    return PublishRefusal(reason)


class Attribution(BaseModel):
    """Who produced one task's outcome, taken entirely from server-written fields."""

    outcome: str
    annotated_by: str
    annotated_at: datetime | None = None
    reviewed_by: str | None = None
    reviewed_at: datetime | None = None
    review_action: str | None = None
    lead_time_seconds: float | None = None


class PublishPlan(BaseModel):
    """What the whole of a publish's items comes to, read once from each of them in turn (:class:`Planner`): its counts,
    the tables they were read from, and where each batch of its rows starts. Never the rows, which are as many as the
    project's labels: each batch reads its own again (:class:`BatchRows`)."""

    project_id: str
    publish_id: str
    accepted_count: int = 0
    skipped_count: int = 0
    row_count: int = 0
    #: Rows that are real shapes. Sentinels are decisions, not annotations, and counting them as labels would overstate
    #: every published dataset by its skip rate.
    shape_count: int = 0
    batches: list[PublishBatch] = Field(default_factory=list)
    #: Per source dataset, the DISTINCT captured versions (sorted, `None` = uncaptured), as each published row names its
    #: item's.
    dataset_versions: dict[str, list[int | None]] = Field(default_factory=dict)
    #: Items whose send recorded NO dataset at all. They appear nowhere in `dataset_versions`, so
    #: without this count a plan mixing captured and uncaptured items would name inputs as though complete — stamping a
    #: READ edge that claims provenance for items that never recorded any (the A-1 audit finding).
    sources_uncaptured: int = 0


def _lead_time(task: Task) -> float | None:
    """How long the item was held to be labelled, in seconds: its claims added up, each from the claim (or the assignment)
    to whatever ended it. None where the trail has shed steps (`Task.trim_history`), so no longer holds every claim."""
    if task.transitions_dropped:
        return None
    held = 0.0
    taken: datetime | None = None
    for step in task.transitions:
        if step.to_state == TaskState.CLAIMED:
            taken = taken or step.at
        elif taken is not None:
            held += (step.at - taken).total_seconds()
            taken = None
    return held


def _attribution(task: Task, outcome: str) -> Attribution:
    """Project one terminal task into an attribution row.

    `submitted_by` is required for an ACCEPTED task a person decided (one its project's automatic acceptance took was
    submitted by nobody, and says so in its record): accepted with nobody recorded as having
    submitted it means the audit trail is broken, and anonymous provenance in the lakehouse is worse
    than no publish — once written it is indistinguishable from the real thing. A SKIPPED task may
    legitimately have no submitter (skipped straight from a claim), so it is credited to the actor
    that skipped it, or to nobody.
    """
    if outcome == "accepted" and not task.submitted_by and (task.auto_acceptance is None or task.auto_acceptance.closed_at is not None):
        raise _refused(
            f"Nobody is recorded as having submitted the item {item_named(task)}. Reopen it and have it submitted again.",
            f"task {task.task_id} is accepted and names no submitter",
        )
    return Attribution(
        outcome=outcome,
        annotated_by=task.submitted_by or "",
        annotated_at=task.submitted_at,
        reviewed_by=task.reviewed_by,
        reviewed_at=task.reviewed_at,
        review_action=task.review_action,
        lead_time_seconds=_lead_time(task),
    )


def _row(
    project: AnnotationProject,
    task: Task,
    attribution: Attribution,
    shape: Shape | None,
    *,
    publish_id: str,
    published_at: datetime,
    links: list[Link] | None = None,
) -> dict[str, Any]:
    """One row of `PUBLISHED_LABELS_SCHEMA`. `shape=None` builds the sentinel. `links` are the edges that leave
    this shape."""
    source = task.source
    return {
        "project_id": project.project_id,
        "project_slug": project.slug,
        "publish_id": publish_id,
        "task_id": task.task_id,
        "task_outcome": attribution.outcome,
        "item_source_kind": source.kind,
        "item_dataset": source.where or "",
        "item_keys": list(source.keys),
        "item_table": source.table,
        "item_table_version": source.dataset_version if source.table else None,
        "item_table_uuid": source.table_uuid if source.table else None,
        "annotation_id": shape.shape_id if shape else "",
        "shape_type": shape.shape_type if shape else NO_SHAPE,
        "x": shape.x if shape else None,
        "y": shape.y if shape else None,
        "width": shape.width if shape else None,
        "height": shape.height if shape else None,
        "rotation": shape.rotation if shape else None,
        "polygon": list(shape.polygon) if shape else [],
        "time_start": shape.time_start if shape else None,
        "time_end": shape.time_end if shape else None,
        "time_base_num": shape.time_base.num if shape and shape.time_base else None,
        "time_base_den": shape.time_base.den if shape and shape.time_base else None,
        "mask": shape.mask if shape else None,
        "mask_height": shape.mask_height if shape else None,
        "mask_width": shape.mask_width if shape else None,
        "label": shape.label if shape else None,
        "label_path": task.ontology.path(shape.label) if shape and shape.label else None,
        "text": shape.text if shape else None,
        "parent_id": shape.parent_id if shape else None,
        "char_start": shape.char_start if shape else None,
        "char_end": shape.char_end if shape else None,
        "attributes": _json_attributes(shape),
        "links": _json_links(links),
        "group": shape.group if shape else None,
        "difficult": bool(shape.difficult) if shape else False,
        "source": _source_kind(shape),
        "model_id": _model_id(shape),
        "model_version": shape.model_version if shape else None,
        "confidence": shape.confidence if shape else None,
        "accepted_by": _accepted_by(shape),
        "accepted_kind": (MODEL_AUTO if shape.auto_accepted else PERSON) if shape else None,
        "auto_threshold": task.auto_acceptance.threshold if shape and shape.auto_accepted and task.auto_acceptance else None,
        "auto_checked": task.auto_acceptance.checked if shape and shape.auto_accepted and task.auto_acceptance else None,
        "created_at": shape.created_at if shape else None,
        "updated_at": shape.updated_at if shape else None,
        # Server-stamped provenance. Read off the TASK, so a client payload cannot reach it.
        # `reviewed_by` is '' rather than null when review was waived (§7.1) — the column says "no
        # reviewer", which is a fact, instead of "unknown", which is not what happened.
        "annotated_by": attribution.annotated_by,
        "annotated_at": attribution.annotated_at,
        "reviewed_by": attribution.reviewed_by or "",
        "reviewed_at": attribution.reviewed_at,
        "review_action": attribution.review_action or NO_SHAPE,
        "lead_time_seconds": attribution.lead_time_seconds,
        "published_at": published_at,
    }


def _accepted_by(shape: Shape | None) -> str:
    """Who stands behind a label: the model that accepted its own proposal (`model:<name>`), else the person who last
    wrote it."""
    if shape is None:
        return ""
    if shape.auto_accepted:
        return shape.source or ""
    return shape.reviewer or ""


def _source_kind(shape: Shape | None) -> str:
    """Where a row's shape came from, the model's name apart (`model_id`): a model's shape is stored as `model:<name>`."""
    if shape is None:
        return ""
    source = shape.source or "human"
    return "model" if source.startswith(MODEL_SOURCE) else source


def _model_id(shape: Shape | None) -> str | None:
    if shape is None or not (shape.source or "").startswith(MODEL_SOURCE):
        return None
    return (shape.source or "").removeprefix(MODEL_SOURCE)


def _json_links(links: list[Link] | None) -> str:
    """The JSON text for one row's `links` — the edges that leave its shape, `[{"name", "to"}]`.

    Sorted like `_json_attributes` (replay determinism), and always valid JSON: `[]` for the
    sentinel, a shapeless row, or a draft with no relations — never `""`, which the `pa.json_()`
    column refuses at write time."""
    if not links:
        return "[]"
    outgoing = sorted(
        ({"name": link.name, "to": link.to_shape} for link in links),
        key=lambda e: (e["name"], e["to"]),
    )
    return json.dumps(outgoing, separators=(",", ":"))


def _json_attributes(shape: Shape | None) -> str:
    """The JSON text for one row's `attributes` (§7.1), landing in a `pa.json_()` column.

    Sorted keys so a replayed publish produces byte-identical rows — an activity that replays after a
    crash must not rewrite the dataset differently.

    It must always return VALID JSON, and that is now load-bearing rather than tidy: under
    `pa.string()` malformed text landed happily and only broke whoever parsed it later, whereas Lance
    refuses to encode it into a JSON column and fails the whole publish write. `{}` for a shapeless
    row is the reason this never returns `""`.
    """
    return json.dumps(dict(sorted(shape.attributes.items())), separators=(",", ":")) if shape else "{}"


def item_rows(project: AnnotationProject, task: Task, draft: Draft | None, *, publish_id: str, published_at: datetime) -> Iterator[dict[str, Any]]:
    """The rows one item contributes, in order, each built as it is asked for.

    Raises:
        PublishRefusal: The item is not decided, its record names nobody who submitted it, or its labels are timed and its
            time base is not known.
    """
    if task.state is TaskState.ACCEPTED:
        attribution = _attribution(task, "accepted")
        # A label is a shape a person made or kept. One a person turned down (`rejected`) is not a label, and neither
        # is a proposal nobody settled, which no accepted item holds (ADR 0019) and which is left out here whatever
        # path a draft took. A link is published only between two shapes that are.
        shapes, links = labels_of(draft)
        # Every time in its item's base, the one its dataset declares (`annotator.item_time`). A timed row of an item
        # whose base is not kept names no frame or sample of it: the publish door reads the base of every such item
        # before the publish starts, so one here is an item whose dataset declared none then.
        shapes = [in_item_base(shape, task.media.time_base) for shape in shapes]
        if unbased := [s.shape_id for s in shapes if s.time_base is not None and s.time_base != task.media.time_base]:
            raise _refused(
                f"The item {item_named(task)} has labels with times, and its dataset does not say how long a unit of them lasts. "
                "Whoever looks after the dataset must give it a time base.",
                f"task {task.task_id}'s labels {unbased[:5]} are timed and its item's time base is not known",
            )
        if not shapes:
            # Accepted with no shapes is a real decision ("nothing to annotate here"), and it is
            # recorded as one rather than vanishing.
            yield _row(project, task, attribution, None, publish_id=publish_id, published_at=published_at)
        leaving: dict[str, list[Link]] = defaultdict(list)
        for link in links:
            leaving[link.from_shape].append(link)
        for shape in shapes:
            yield _row(project, task, attribution, shape, publish_id=publish_id, published_at=published_at, links=leaving.get(shape.shape_id))
    elif task.state is TaskState.SKIPPED:
        # ONE sentinel row, and NONE of the draft's shapes (§7.1).
        yield _row(project, task, _attribution(task, "skipped"), None, publish_id=publish_id, published_at=published_at)
    else:
        raise _refused(f"The item {item_named(task)} is neither accepted nor skipped. Accept or skip it.", f"task {task.task_id} is {task.state}")


#: Where a pick of the best copy names none that is accepted.
PICK_AGAIN: Final = "The copy picked as the best of an item is not among its accepted copies. Pick the best copy again under Copies."


class Planner:
    """Decides a whole publish from its items taken one after another, in task-id order, holding none of them.

    What only the whole can say is refused at the end (:meth:`plan`): a pick that names no accepted replica of its group,
    then the first item that cannot be published. ``batch_bytes`` is the estimate a batch is cut at (:func:`row_bytes`):
    the rows alone decide the cut, so the same items always make the same batches. A row past it on its own is a batch of
    its own, and a plan has at least one batch."""

    def __init__(self, project: AnnotationProject, *, publish_id: str, published_at: datetime, batch_bytes: int) -> None:
        self._project = project
        self._published_at = published_at
        self._batch_bytes = batch_bytes
        self._plan = PublishPlan(project_id=project.project_id, publish_id=publish_id)
        #: The items of each group somebody picked from, and their states: what a pick is judged by.
        self._picked_from: dict[str, dict[str, TaskState]] = {}
        self._refusal: PublishRefusal | None = None
        self._open = PublishBatch(index=0, start=0, end=0)
        self._open_bytes = 0

    def take(self, task: Task, draft: Draft | None) -> None:
        """The next item."""
        if task.replica_of in self._project.adjudications:
            self._picked_from.setdefault(task.replica_of, {})[task.task_id] = task.state
        # Version capture per source, from the SEND capture, as each published row names its item's. Only the table the
        # server stamped at send is an input; a source with none (a dataset that declares no search, a send that named
        # no dataset) is uncaptured.
        if source := task.source.table:
            versions = self._plan.dataset_versions.setdefault(source, [])
            if task.source.dataset_version not in versions:
                versions.append(task.source.dataset_version)
                versions.sort(key=lambda v: (v is not None, v if v is not None else 0))
        else:
            self._plan.sources_uncaptured += 1
        if self._refusal is not None:
            return
        try:
            for index, row in enumerate(item_rows(self._project, task, draft, publish_id=self._plan.publish_id, published_at=self._published_at)):
                self._count(task, index, row)
        except PublishRefusal as refusal:
            self._refusal = refusal
            return
        if task.state is TaskState.ACCEPTED:
            self._plan.accepted_count += 1
        else:
            self._plan.skipped_count += 1

    def _count(self, task: Task, index: int, row: dict[str, Any]) -> None:
        """Put the item's row ``index`` in the batch it belongs to."""
        cost = row_bytes(row)
        at = self._plan.row_count
        if at > self._open.start and self._open_bytes + cost > self._batch_bytes:
            self._close()
        if at == self._open.start:
            self._open.first_task, self._open.first_row = task.task_id, index
        self._open_bytes += cost
        self._plan.row_count += 1
        self._plan.shape_count += row["shape_type"] != NO_SHAPE

    def _close(self) -> None:
        at = self._plan.row_count
        self._open.end = at
        self._plan.batches.append(self._open)
        self._open, self._open_bytes = PublishBatch(index=len(self._plan.batches), start=at, end=at), 0

    def plan(self) -> PublishPlan:
        """The plan of every item taken.

        Raises:
            PublishRefusal: The items cannot be published.
        """
        # A pick that no longer names an ACCEPTED replica is refused, not silently dropped: the group
        # was adjudicated, then someone reopened the winner, and a published project whose canonical
        # pick points at work that is not in the accepted set would lie about what was published.
        for group, adjudication in sorted(self._project.adjudications.items()):
            members = self._picked_from.get(group)
            if members is None:
                raise _refused(PICK_AGAIN, f"the pick of group {group} names {adjudication.task_id}, and the project holds no copy of that group")
            if adjudication.task_id not in members:
                # Membership by `replica_of` — the authoritative grouping — not by id shape: a
                # client-chosen id like `g1-r1-r2` (a member of group `g1-r1`) passes any string check
                # on `g1` (audit finding), and a pick naming another group's work as canonical lies.
                raise _refused(PICK_AGAIN, f"the pick of group {group} names {adjudication.task_id}, which is not a member of that group")
            picked_state = members[adjudication.task_id]
            if picked_state is not TaskState.ACCEPTED:
                raise _refused(PICK_AGAIN, f"the pick of group {group} names {adjudication.task_id}, which is {picked_state} rather than accepted")
        if self._refusal is not None:
            raise self._refusal
        self._close()
        return self._plan


def publish_inputs(plan: PublishPlan, lakehouse: str) -> PublishInputs:
    """The inputs a publish names (§7.2): every version of a ``lakehouse`` table its items captured at send, never
    fabricated.

    A plan's sources are only the tables the server stamped at send (`ItemSource.table`, ``<source>~<id>``), each a table
    the sender could read, so every captured pair of the lakehouse is a table reference the catalog can check; one of
    another source counts as outside, and a version not captured as uncaptured, with the items that named no table. The
    catalog takes several datasets and several versions alike."""
    tables: list[tuple[str, int]] = []
    uncaptured = plan.sources_uncaptured
    outside = 0
    for table, versions in plan.dataset_versions.items():
        source, _, _ = table.partition(SOURCE_SEPARATOR)
        for version in versions:
            if version is None:
                uncaptured += 1
            elif source != lakehouse:
                outside += 1
            else:
                tables.append((table, version))
    return PublishInputs(tables=sorted(tables), uncaptured=uncaptured, outside=outside)


def table_metadata(project: AnnotationProject, plan: PublishPlan) -> dict[str, str]:
    """The keys every batch's Arrow schema carries as its metadata, so the table's schema holds them from its first
    version, where any stock reader finds them (`lance.dataset(...).schema.metadata`; `docs/PUBLISHED-LABELS.md`). All
    strings, as schema metadata is a bytes map: the numbers are rendered here rather than left to a serializer.

    ``annotation.row_count`` is how a pipeline tells a whole publish from one still being written: a publish of several
    batches commits one version per batch, and its table holds every row only once it holds this many.
    ``annotation.format_version`` is the label format's version (`annotator.projects.label_format`), which the table's
    create fixes for every later version of it."""
    return {
        PROJECT_ID_KEY: project.project_id,
        PUBLISH_ID_KEY: plan.publish_id,
        TASK_COUNT_KEY: str(plan.accepted_count + plan.skipped_count),
        ACCEPTED_COUNT_KEY: str(plan.accepted_count),
        SKIPPED_COUNT_KEY: str(plan.skipped_count),
        ROW_COUNT_KEY: str(plan.row_count),
        "annotation.batch_count": str(len(plan.batches)),
        "annotation.review_required": str(project.review_required).lower(),
        CLASSES_KEY: classes_said([PublishedClass(name=c.name, colour=c.colour, parent=c.parent, group=c.group) for c in project.ontology.classes]),
        # §7.1: a downstream consumer must know what SHAPE of labels this table holds. `kind` is a
        # free string now (aligned with Hugging Face pipeline ids by convention), so an empty one is
        # a real answer — an unconstrained project genuinely has no task type, and inventing
        # "bbox-detection" for it would be a claim nothing made.
        "annotation.task_kind": project.ontology.kind,
        **format_metadata(),
    }


#: What one row costs on the wire beyond its values: an offset per string and list column, its validity bits and the
#: fixed-width columns. Measured 2026-11-30 (pyarrow 25.0.0): 5,000 rows of short values encode to 221 bytes a row, so this
#: overstates a row's share and a batch encodes under its budget.
ROW_OVERHEAD_BYTES: Final = 256


def row_bytes(row: dict[str, Any]) -> int:
    """What one row is estimated to cost in a batch's Arrow body: its values' bytes and :data:`ROW_OVERHEAD_BYTES`."""
    size = ROW_OVERHEAD_BYTES
    for value in row.values():
        if isinstance(value, str):
            size += len(value.encode())
        elif isinstance(value, list):
            size += sum(len(v.encode()) + 4 if isinstance(v, str) else 4 for v in value)
    return size


#: How many rows, and about how many bytes of them, wait as Python values before they become Arrow. A row's values weigh
#: some ten times what they encode to, so a batch is never whole as rows, only as the Arrow it is sent as.
CHUNK_ROWS: Final = 1_000
CHUNK_BYTES: Final = 1024 * 1024


class BatchRows:
    """The rows of one batch as the Arrow table it is sent as, from the items that hold them taken one after another."""

    def __init__(self, project: AnnotationProject, batch: PublishBatch, *, publish_id: str, published_at: datetime) -> None:
        self._project = project
        self._batch = batch
        self._publish_id = publish_id
        self._published_at = published_at
        self._rows: list[dict[str, Any]] = []
        self._bytes = 0
        self._chunks: list[pa.Table] = []
        #: How many of the batch's rows were taken.
        self.held = 0

    @property
    def whole(self) -> bool:
        return self.held == self._batch.rows

    def take(self, task: Task, draft: Draft | None) -> None:
        """The next item, from the batch's `first_task` on: of that one, the rows from `first_row`."""
        skipped = self._batch.first_row if task.task_id == self._batch.first_task else 0
        rows = item_rows(self._project, task, draft, publish_id=self._publish_id, published_at=self._published_at)
        for row in itertools.islice(rows, skipped, skipped + self._batch.rows - self.held):
            self._rows.append(row)
            self._bytes += row_bytes(row)
            self.held += 1
            if len(self._rows) >= CHUNK_ROWS or self._bytes >= CHUNK_BYTES:
                self._flush()

    def _flush(self) -> None:
        self._chunks.append(pa.Table.from_pylist(self._rows, schema=PUBLISHED_LABELS_SCHEMA))
        self._rows, self._bytes = [], 0

    def table(self, metadata: dict[str, str]) -> pa.Table:
        """The batch, typed by the published schema (so an all-sentinel batch still carries every column's type) and
        carrying the table's ``metadata``, each column one array."""
        if self._rows or not self._chunks:
            self._flush()
        chunks, self._chunks = self._chunks, []
        whole = chunks[0] if len(chunks) == 1 else pa.concat_tables(chunks).combine_chunks()
        return whole.replace_schema_metadata(metadata)


def encode_batch(table: pa.Table) -> bytes:
    """One batch as the Arrow-IPC stream body a catalog write door takes.

    A later run sends a batch again under the key it was first sent with (`annotator.projects.saga`), so the same rows
    must encode to the same bytes. They do, in one process and across processes (measured 2026-11-30 on pyarrow 25.0.0,
    three runs under different hash seeds), and however many chunks the table was made of, once they are one array a
    column (the recorded bodies of `test_a_publish_read_in_parts_writes_what_it_always_wrote.py`)."""
    return encode_arrow_stream(table)
