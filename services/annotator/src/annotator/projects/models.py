"""The annotation-project domain: four documents, two state machines, one publish record.

Server-side counterpart of `frontend/packages/labeling`'s `LabelOp` model.

Deliberately store-free and corpus-free. This module imports nothing from the lakehouse plane — no
`lancekit`, no registry, no dataset handle — because an annotation project's state (tasks, claims,
drafts, reviews) is the annotator's own and never enters the governed plane until a publish. The
import guard in `services/annotator/tests/test_annotation_projects_machine.py` makes that mechanical rather than a
promise; the documents are stored by `annotator.state.store`.

Ids are random (`uuid4().hex`): when a document was made is a stamp of its own. A sent item's id begins with its place
in its send (`sent_id`), which with the send's instant is the order items stand in.
"""

from __future__ import annotations

import re
from datetime import datetime
from enum import StrEnum
from typing import Annotated, Final, Literal, Self
from uuid import uuid4

from pydantic import AfterValidator, BaseModel, Field, model_validator

from annotator.model_endpoint.protocol import NAME_PATTERN
from annotator.projects.ontology import LabelOntology
from annotator.text import MAX_NAME, Shown, Text, UnitKeyText
from workbench.media_time import TimeBase, Unit
from workbench.published_labels import LabelFormatVersion


def new_id() -> str:
    """A fresh document id (uuid4 hex, per §4)."""
    return uuid4().hex


def sent_id(place: int) -> str:
    """A fresh id for the item at ``place`` (from 0) in its send: eight hex digits of the place, then 96 random bits, so
    a send's ids sort in the order it named its items."""
    return f"{place:08x}{uuid4().hex[8:]}"


class ProjectState(StrEnum):
    """§5.1. `publish_failed` is a distinct resting state so a retry is a legal edge, not a reset."""

    DRAFT = "draft"
    LABELING = "labeling"
    FROZEN = "frozen"
    PUBLISHING = "publishing"
    PUBLISHED = "published"
    PUBLISH_FAILED = "publish_failed"
    ARCHIVED = "archived"


class TaskState(StrEnum):
    """§5.2 — one axis, six states. A task is in exactly one of these, always."""

    UNASSIGNED = "unassigned"
    CLAIMED = "claimed"
    IN_REVIEW = "in_review"
    CHANGES_REQUESTED = "changes_requested"
    ACCEPTED = "accepted"
    SKIPPED = "skipped"


#: Publishing requires EVERY task terminal (§5.1). A task in `in_review` blocks it — the owner's
#: "nothing lands before that", enforced rather than described.
TERMINAL_TASK_STATES: frozenset[TaskState] = frozenset({TaskState.ACCEPTED, TaskState.SKIPPED})

SkipPolicy = Literal["requeue_for_others", "requeue_for_me", "terminal"]
ShapeType = Literal["bbox", "polygon", "mask", "keypoint", "polyline", "segment", "tag", "text"]
ReviewAction = Literal["accepted", "fix_and_accept", "request_changes"]
#: The review decisions, and what each records as the reviewer's action.
REVIEW_ACTIONS: Final[dict[str, ReviewAction]] = {"accept": "accepted", "fix_and_accept": "fix_and_accept", "request_changes": "request_changes"}
#: Where a draft's contents came from. `import` is its own member rather than being folded into
#: `model`: imported work may be a model's output OR a person's, made in another tool, and calling
#: a human's labels "model" would put a false provenance claim onto every row they eventually
#: publish. The distinction is the whole reason this field exists.
DraftOrigin = Literal["human", "model", "propagated", "import"]
#: `text` is a first-class modality: the document IS the canvas (token classification, NER over
#: transcriptions), sent and opened like any other kind.
MediaKind = Literal["image", "audio", "video", "text"]


class MediaRef(BaseModel):
    """What kind of media an item is, and its size when known. It names no link: a task's picture is signed by the viewer
    from the item's key, on the reader's own read, and a link a sender stored would serve without it."""

    kind: MediaKind
    width: int | None = None
    height: int | None = None
    #: How long one of a recording's samples or a film's frames lasts, as its dataset declares it (`annotator.item_time`):
    #: read from the dataset when the item is sent, or by the first door that reads the item once its dataset declares
    #: one, never taken from a sender. None until then, and on an item no time is counted in.
    time_base: TimeBase | None = None


class ItemSource(BaseModel):
    """The send capture (§4.5): what selection produced this task."""

    kind: Literal["chunks", "scope", "corpus"]
    keys: list[Text] = Field(default_factory=list)
    where: Text | None = None
    #: The version of `table` the sender was looking at when they sent the item (§4.5's reproducibility capture). The
    #: sender names it; the send keeps it only once the catalog confirms `table` has that version, as the sender reads it
    #: (`project_events._refuse_unheld_versions`), and drops it when the source names no table. Every kept
    #: (table, version) of the published items is an input the publish names (`publish.publish_inputs`); an item with
    #: none names none, and a target under the run rule then refuses the publish before it writes.
    dataset_version: int | None = Field(default=None, ge=1)
    #: The governed table the item was read from, which `dataset_version` is a version of, by its qualified name: written by
    #: the server at send, as the catalog showed the sender the one of the dataset's tables they named, or its default
    #: search's (`annotator.corpus.input_tables`); None for a dataset that declares no search. Only this table is ever a
    #: publish's input.
    table: Text | None = None
    #: The identity the lakehouse gives `table` (DescribeTable's ``sjobod.uuid``) as the sender's read answered it at send,
    #: written by the server beside `table`; None for a source that gives none. A table made again under the same name
    #: has another, so a published row names exactly the table its item was read from.
    table_uuid: Text | None = None


#: The most keys one sent item's source names.
MAX_SOURCE_KEYS: Final = 64


class SentSource(ItemSource):
    """An item's source as a sender states it: the stored shape, held to the bounds of what comes in. A stored source is
    read as it was written, so the bounds are here only, where Pydantic names the field past one."""

    keys: list[UnitKeyText] = Field(default_factory=list, max_length=MAX_SOURCE_KEYS)
    where: Annotated[Text, Field(max_length=MAX_NAME)] | None = None
    #: The table of the dataset the item was read from, by its name in the dataset: one its searches list. The default
    #: search's where the sender names none.
    table: Annotated[Text, Field(max_length=MAX_NAME)] | None = None


class Transition(BaseModel):
    """One audit row. The FSM is insert-only: a transition is never EDITED.

    It can be shed, though, and that is not the same thing: past :data:`MAX_TRANSITIONS` the OLDEST
    rows fall off the task document and `Task.transitions_dropped` counts them, because the document
    is rewritten whole on every write and an unbounded trail makes each event cost more than the
    last. The durable record of a transition is the audit/lineage plane; this list is the task's own
    recent history.
    """

    at: datetime
    by: str
    event: str
    from_state: str = Field(alias="from")
    to_state: str = Field(alias="to")

    #: `from` is a Python keyword, so the field is `from_state` and the WIRE name is the alias.
    #: `serialize_by_alias` makes the wire shape the default in both directions — without it a caller
    #: that forgets `by_alias=True` silently emits `from_state`/`to_state`, and the audit trail ends
    #: up with two shapes depending on which code path wrote the row.
    model_config = {"populate_by_name": True, "serialize_by_alias": True}


class ReviewNote(BaseModel):
    """Reviewer feedback (§4.2), appended and never edited — bounded like `Transition`.

    Past :data:`MAX_REVIEW_NOTES` the oldest notes fall off and `Task.review_notes_dropped` counts
    them; what a returning annotator needs is the latest request, and the document is rewritten
    whole on every write.
    """

    by: str
    at: datetime
    action: ReviewAction
    message: str = ""
    shape_ids: list[str] = Field(default_factory=list)


#: The status of a proposal: a model's shape no person has kept or removed yet. And how a model's row names its model.
PROPOSED: Final = "prediction"
MODEL_SOURCE: Final = "model:"
#: The statuses of a draft's shape that is not a label: one a person turned down, and a model's proposal nobody settled.
#: Neither is judged as the item's work at submit, and neither is published.
NOT_A_LABEL: Final = frozenset({"rejected", PROPOSED})


class Shape(BaseModel):
    """One annotation. Carries its own provenance so the payload stays mode-blind."""

    shape_id: str = Field(default_factory=new_id)
    shape_type: ShapeType
    x: float | None = None
    y: float | None = None
    width: float | None = None
    height: float | None = None
    rotation: float | None = None
    polygon: list[float] = Field(default_factory=list)
    #: WHEN, on a recording or a film: the first and the last of its media's units the shape covers (a keyframe's or a
    #: shape pinned to a frame: the one frame twice), counted from 0 in its media's own `time_base` (a frame at the film's
    #: frame rate, a sample at the recording's sample rate). All three or none: a shape on a picture or a text has no time.
    time_start: Unit | None = None
    time_end: Unit | None = None
    time_base: TimeBase | None = None
    #: TEXT SPAN. A `text` shape may be a range INTO another annotation's `text`: token-classification
    #: and the value half of KIE on transcribed text are spans, and no amount of pixel geometry
    #: expresses one. `parent_id` addresses the row by ID — rows renumber on reload, so an index would
    #: silently re-point at a different annotation.
    parent_id: str | None = None
    char_start: int | None = None
    char_end: int | None = None
    #: A brush mask (label format 4, `annotator.projects.masks`): its run lengths, column-major, in COCO's compressed
    #: string, over a picture of `mask_height` rows and `mask_width` columns, which the row's box places on the item.
    #: Held to that at every door a mask enters by (the save's `NewAnnotation`, a send's `PredictionShape`, an import's
    #: rows, the migration's move from format 3) rather than here: a stored draft is read on every wire read and save,
    #: and a mask it holds was checked when it came in.
    mask: str | None = None
    mask_height: int | None = None
    mask_width: int | None = None
    label: str | None = None
    text: str | None = None
    attributes: dict[str, str] = Field(default_factory=dict)
    group: str | None = None
    difficult: bool = False
    source: str | None = None
    model_version: str | None = None
    confidence: float | None = None
    #: The canvas's review state of the row: `accepted` for drawn work, `prediction` for a model's proposal no person
    #: has kept yet, and whatever the reviewer sets. Its active-learning `uncertainty` rides beside `confidence`.
    status: str = "accepted"
    uncertainty: float | None = None
    #: The mark of a label accepted by a model with no person (ADR 0031): a proposal of the model the row names, at its
    #: `model_version` and `confidence`, the project's automatic acceptance took (`annotator.projects.auto_accept`). It
    #: holds while no person changes the row: any edit of it clears it, and a check that sends the item back returns the row
    #: to a proposal.
    auto_accepted: bool = False
    #: Whether a person changed a model's row (its class, text, attributes, group, kind of shape, geometry, times or span)
    #: after the model made it: what tells a proposal people changed from one they kept as it was. Set by the save
    #: (`annotator.annotations.work.apply_save`), never by the caller; a person's own row never carries it.
    edited: bool = False
    #: Who last wrote the row and when it was made and last changed, stamped by the server on every save that touches
    #: it (`annotator.annotations.work`), never taken from the caller.
    reviewer: str | None = None
    created_at: datetime | None = None
    updated_at: datetime | None = None

    @model_validator(mode="after")
    def _a_time_is_its_units_and_their_base(self) -> Self:
        timed = (self.time_start is not None, self.time_end is not None, self.time_base is not None)
        if any(timed) and not all(timed):
            raise ValueError("a shape's time is its first and last unit and their time base, all three or none")
        if self.time_start is not None and self.time_end is not None and self.time_end < self.time_start:
            raise ValueError(f"time_end {self.time_end} is before time_start {self.time_start}")
        return self


class Link(BaseModel):
    """One typed edge between two shapes in a draft — the structure KIE and DocVQA need.

    Key information extraction is a key→value linking problem and document VQA binds a question to
    the region that answers it. Neither is a per-shape property, so no amount of attribute typing
    reaches them. The ontology declares which links are LEGAL (`RelationClass`); this is one that
    was actually drawn.

    Endpoints are shape IDs, not indices: a draft is replaced whole on every save, and an index
    would silently re-point at a different shape the moment one is deleted.
    """

    name: str
    from_shape: str
    to_shape: str


class Draft(BaseModel):
    """ONE document per task holding its work in progress: the whole shape set of its item's unit as a single list
    (§4.3), and the links between them.

    It is the one store of work in progress: the canvas reads it and saves its changes to it (`annotator.annotations`),
    the submit judges it, the review and the compare read it, and only the publish writes it to the lakehouse. Not a
    row per shape: a save is one keyed write guarded by `revision`, which the canvas's door serves as
    `X-Annotations-Version`, so two tabs cannot silently lose each other's work (a mismatch is a 409). Every revision
    is kept in the bounded history (`annotator.state.store.MAX_DRAFT_HISTORY`).
    """

    task_id: str
    project_id: str
    author: str
    shapes: list[Shape] = Field(default_factory=list)
    #: The links drawn between those shapes: what the submit check reads to satisfy an ontology's REQUIRED relation.
    links: list[Link] = Field(default_factory=list)
    revision: int = 0
    updated_at: datetime | None = None
    origin: DraftOrigin = "human"
    #: The label format the draft is written in (`annotator.projects.label_format`): every draft names it, which the
    #: database holds it to, and the store refuses one naming none or another by name.
    format_version: LabelFormatVersion


def labels_of(draft: Draft | None) -> tuple[list[Shape], list[Link]]:
    """The draft's labels: its shapes a person made or kept, and the links between two of them. What a submit is judged on
    and a publish writes, so the two cannot disagree about what an item says."""
    shapes = [s for s in (draft.shapes if draft else []) if s.status not in NOT_A_LABEL]
    held = {s.shape_id for s in shapes}
    return shapes, [k for k in (draft.links if draft else []) if k.from_shape in held and k.to_shape in held]


class Adjudication(BaseModel):
    """Consensus v1's manager merge — a PICK, never a blend.

    The manager names ONE accepted replica of a group as canonical, with their name on it. The pick is kept on the
    project: every replica's rows are published, and nothing in the published table says which was picked. Synthesizing a
    merged shape set would put words in annotators' mouths."""

    task_id: str
    by: str
    at: datetime


class PublishBatch(BaseModel):
    """One batch of a publish's rows, planned once when the publish first runs and written once under its own key."""

    index: int = Field(ge=0)
    #: The plan's rows ``[start, end)`` the batch holds, fixed at planning: every later run sends these, whatever its
    #: byte budget is then, so no row is written twice or skipped.
    start: int = Field(ge=0)
    end: int = Field(ge=0)
    #: The item that holds the batch's first row, and which of its rows that is: where a run that writes the batch starts
    #: reading. An item's rows may fill several batches.
    first_task: str = ""
    first_row: int = Field(default=0, ge=0)
    #: The SHA-256 of the Arrow body first sent under the batch's key, None until it is first sent. A resend under that
    #: key must carry the same bytes (the catalog refuses another body under a used key), so a later run re-encodes the
    #: batch and sends it only when it encodes to these.
    digest: str | None = None
    #: When the batch was first sent, on the database's clock: past the lakehouse's key lifetime a resend is not judged
    #: by the key any more, so the table is read instead (`annotator.projects.saga`).
    first_sent_at: datetime | None = None
    #: The version the batch's write committed, once its answer was had; None while it is unsent or unanswered.
    version: int | None = None

    @property
    def rows(self) -> int:
        return self.end - self.start


#: What a published or exported table's schema says (`annotator.projects.publish.table_metadata`), in its order. A JSONB
#: object gives its keys back in an order of its own, and every run must encode a batch to the bytes its digest is of.
type TableMetadata = tuple[tuple[str, str], ...]


class PublishInputs(BaseModel):
    """What a publish names as its run's inputs: every catalog table its items came from, at the version each was
    captured at, and how many sources could name none."""

    #: ``(table id, version)``, sorted: each distinct pair the items captured.
    tables: list[tuple[str, int]] = Field(default_factory=list)
    #: Sources that name no input: a table recorded with no captured version, and items whose source names no table.
    uncaptured: int = 0
    #: Captured table versions of a source other than the lakehouse: recorded in the published rows (`item_table`), and
    #: never an input, since a lakehouse commit names only the lakehouse's own tables.
    outside: int = 0


class PublishWrites(BaseModel):
    """What a publish in progress has written: what stands when a run is cut short, and where the next run resumes."""

    table_id: str
    batches: int = Field(ge=1)
    rows: int = Field(ge=0)
    shapes: int = Field(ge=0)
    #: Every batch of the publish, planned when it first ran.
    planned: list[PublishBatch] = Field(default_factory=list)
    #: What the table's schema says and what the run read, decided with the batches: a later run writes the rest of them
    #: without reading the project's items over.
    metadata: TableMetadata
    inputs: PublishInputs
    #: An item was reopened after the publish failed with part of it written: what the batches hold is not what the
    #: project says any more, so none of them is written again.
    outdated: bool = False

    @property
    def written(self) -> list[PublishBatch]:
        """The batches whose write was answered, in order."""
        return [batch for batch in self.planned if batch.version is not None]

    @property
    def sent(self) -> bool:
        """Whether any batch was ever sent, answered or not."""
        return any(batch.first_sent_at is not None for batch in self.planned)


class PublishFence(BaseModel):
    """What a publish run's every write to its project is held to (`AnnotatorStore` fenced calls): the project is still
    `publishing` the publish ``publish_id``, and, for a run under a lease, ``owner`` still holds that lease."""

    model_config = {"frozen": True}

    #: The publish the run drives: the project's `pending_publish_id` when the run started (None when it carries none).
    publish_id: str | None
    #: The lease holder the run claimed under (`Runner.owner`); None for a run driven with no lease, as the
    #: saga's own tests drive it.
    owner: str | None = None


class PublishFenced(Exception):
    """A publish run's write to its project was refused by its fence: the project left `publishing`, moved to another
    publish, or another run holds the lease now. The run stops, having changed nothing."""


class AbandonedPublish(BaseModel):
    """A publish given up after it failed (`abandon_publish`): the table it was writing, kept where it stands, which no
    publish marked whole (it holds fewer rows than its `annotation.row_count`)."""

    publish_id: str
    table_id: str
    #: The version the table stood at, and the batches it held of how many; None and 0 when nothing was written.
    version: int | None = None
    batches_written: int = 0
    batches: int = 0
    abandoned_at: datetime
    abandoned_by: str


class ExportKind(StrEnum):
    """What an export target is written as (ADR 0039): a plain Lance table, or a folder in the Hugging Face dataset
    layout (a card `README.md` and `data/train.lance`)."""

    LANCE = "lance"
    HUGGINGFACE = "huggingface"


#: An export location's bucket, as S3 spells one, and its key prefix's segments.
_BUCKET: Final = re.compile(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]")
_SEGMENT: Final = re.compile(r"[A-Za-z0-9._-]{1,128}")


def split_location(location: str) -> tuple[str, str]:
    """``s3://<bucket>[/<prefix>]`` as its bucket and its key prefix (``""`` for none, else segments joined by ``/``).

    Raises:
        ValueError: ``location`` is not an S3 location of a bucket and plain segments (no ``.`` or ``..``, no empty one,
            no trailing slash, at most 16).
    """
    bucket, _, prefix = location.removeprefix("s3://").partition("/")
    segments = prefix.split("/") if prefix else []
    if (
        not location.startswith("s3://")
        or not _BUCKET.fullmatch(bucket)
        or len(segments) > 16
        or any(not _SEGMENT.fullmatch(segment) or segment in {".", ".."} for segment in segments)
    ):
        raise ValueError("not an S3 location: s3://<bucket>[/<prefix>], each segment letters, digits and ._- (never . or ..)")
    return bucket, prefix


def _location(location: str) -> str:
    split_location(location)
    return location


#: An S3 location an export may name (:func:`split_location`).
ExportLocation = Annotated[str, Field(max_length=1024), AfterValidator(_location)]


class ExportTarget(BaseModel):
    """A place a project's accepted labels may be exported to: its kind and an S3 location the workbench was granted."""

    target_id: str = Field(default_factory=new_id)
    kind: ExportKind
    location: ExportLocation
    added_by: str | None = None
    added_at: datetime | None = None


class ExportState(StrEnum):
    WRITING = "writing"
    WRITTEN = "written"
    FAILED = "failed"


class ProjectExport(BaseModel):
    """One export of a project's accepted labels to one of its targets: what it writes, where, and how far it got.

    Its id is the ``publish_id`` of every row it writes and its instant their ``published_at``, both fixed when it starts,
    so a later run builds the same rows. Its batches are planned once, like a publish's, and each is judged landed by the
    rows its table holds (`annotator.projects.exports`). A row of its own, which one run at a time writes under a lease
    (`annotator.state.store`)."""

    export_id: str = Field(default_factory=new_id)
    target_id: str
    kind: ExportKind
    #: The target's location when the export started, and what it writes there: the table for `lance`, the folder for
    #: `huggingface`.
    location: str
    uri: str
    exported_at: datetime
    started_by: str
    #: Who last had it go on after it failed, whose export it then is on the audit trail.
    resumed_by: str | None = None
    state: ExportState = ExportState.WRITING
    #: How many items the project held when the export started, and how many its first read has taken.
    items: int | None = None
    items_read: int = 0
    rows: int | None = None
    batches: list[PublishBatch] = Field(default_factory=list)
    #: The table's version once every batch landed.
    version: int | None = None
    error: str | None = None
    finished_at: datetime | None = None
    #: What the table's schema says, decided with the batches, for a later run to go on by; let go once it is written.
    metadata: TableMetadata = ()
    #: Whether an export that failed may go on where it stopped. Not one whose project's items changed since, nor one
    #: whose table is not as it left it: a new export takes its place.
    resumable: bool = True

    @property
    def batches_written(self) -> int:
        return sum(1 for batch in self.batches if batch.version is not None)

    @property
    def asked_by(self) -> str:
        """Who last started it."""
        return self.resumed_by or self.started_by


#: The most targets one project names, and the most exports it keeps on record (the oldest finished ones go first).
MAX_EXPORT_TARGETS: Final = 16
MAX_EXPORTS_KEPT: Final = 20


class PublishLineage(BaseModel):
    """What the lakehouse's lineage holds of a publish, read back from its provenance door once the publish was written."""

    read_at: datetime
    #: The run the publish named on every write.
    run_id: str
    #: The versions the publish wrote, each read back.
    versions: list[int] = Field(default_factory=list)
    #: The inputs the lakehouse recorded for the run, by name, as it showed them to the workbench.
    inputs: list[str] = Field(default_factory=list)
    #: Whether every version the publish wrote is recorded as a commit of its run, with the inputs it named.
    holds: bool = False
    #: Why it does not hold, or why it could not be read.
    problem: str | None = None


class PublishRecord(BaseModel):
    """Set ONCE, only by the publish workflow (§4.1)."""

    table_id: str
    namespace: str
    #: The table's version once the publish's last batch was written: the version at which it holds every row.
    version: int
    publish_id: str
    published_at: datetime
    published_by: str
    rows: int = 0
    #: The version each batch committed, in order.
    versions: list[int] = Field(default_factory=list)
    #: The lakehouse tables the publish named as its run's inputs, by qualified name.
    inputs: list[str] = Field(default_factory=list)
    #: The lakehouse's lineage of the publish, once read back.
    lineage: PublishLineage | None = None


#: The bound on a task's two append-only histories.
#:
#: The whole document is re-serialised on every write, so without a bound the cost of an event would be
#: proportional to how many events preceded it, with the ceiling set by how long the task lived. `claim`/`release` is a legal loop with nothing rate-limiting it above, and a review
#: can request changes and be re-submitted any number of times.
#:
#: The trail is kept, not discarded: the NEWEST rows survive (that is what a reader is asking for),
#: and what falls off the end is counted in `transitions_dropped` / `review_notes_dropped`. The
#: durable audit record of a transition is the lineage/audit plane, not this document.
MAX_TRANSITIONS: Final = 200
#: The longest title, description and instructions a project takes, and its longest claim lease (a week).
TITLE_MAX: Final = 200
DESCRIPTION_MAX: Final = 4_000
INSTRUCTIONS_MAX: Final = 20_000
LEASE_MAX_SECONDS: Final = 7 * 24 * 3600
MAX_REVIEW_NOTES: Final = 50
#: A model a project names (its judge, the model it samples by), as the model protocol names a model, or nothing.
MODEL_PATTERN: Final = rf"^(?:{NAME_PATTERN})?$"


class SamplingStrategy(StrEnum):
    """Which items a project's queue serves first (ADR 0027, ADR 0034): an order, never captured on an item.

    `least_sure` puts first the items its sampling model is least sure about; `least_alike` those least like the items
    already labelled; `mix` interleaves the two.
    """

    OFF = "off"
    LEAST_SURE = "least_sure"
    LEAST_ALIKE = "least_alike"
    MIX = "mix"


class SampleReason(StrEnum):
    """Why sampling put an item where it is: its model is unsure of it, or it is unlike the labelled items."""

    LEAST_SURE = "least_sure"
    LEAST_ALIKE = "least_alike"


class Chosen(BaseModel):
    """Who chose an item for its project, written by the server at send: the project's sampling, with the reason, the
    number behind it (the model's doubt, or the distance from the nearest labelled or already chosen item) and the model
    that number comes from; or the person who sent it."""

    by: Literal["sampling", "person"]
    kind: SampleReason | None = None
    score: float | None = None
    model: str | None = None


class ModelVersion(BaseModel):
    """A model, as the deployment's model endpoint names it, at one of its versions."""

    model: str
    version: str | None = None


class AutoCheck(BaseModel):
    """A person's check of an automatic acceptance drawn for one: who decided the item in review and when, and whether
    they overturned the model (sent the item back, or changed or removed a label it had accepted)."""

    by: str
    at: datetime
    overturned: bool


class AutoAcceptance(BaseModel):
    """How a model's proposals were accepted on an item with no person (ADR 0031), written by the store in the transaction
    that saved them (`annotator.projects.auto_accept`), never by a caller.

    The draw is reproducible from what is stored: it is `auto_accept.draw` of the task's id and `at`, and the item went to a
    person's check when it fell below `sample_rate`.
    """

    #: When the proposals arrived and were accepted, on the database's clock, and whose save brought them.
    at: datetime
    asked_by: str
    #: The project's setting at that moment: the score every proposal met, and the share sent to a check.
    threshold: float
    sample_rate: float
    draw: float = Field(ge=0, lt=1)
    #: Whether the draw sent the item to a person's check (the review queue) rather than straight to accepted.
    checked: bool
    #: The models and versions whose proposals were accepted, and the labels the acceptance marked.
    models: list[ModelVersion] = Field(default_factory=list)
    shape_ids: list[str] = Field(default_factory=list)
    #: The person's check, once they decided the item; None while it waits, and on an item not drawn for one.
    check: AutoCheck | None = None
    #: When a manager reopened the item, which returned it to people's work: the record stays for the counts, and the
    #: item is no longer the model's (no mark on its labels, no check owed, nothing published as `model-auto`).
    closed_at: datetime | None = None


class Task(BaseModel):
    """§4.2. `lease_expires_at is None` while CLAIMED means manager-pinned — it never expires."""

    task_id: str = Field(default_factory=new_id)
    project_id: str
    state: TaskState = TaskState.UNASSIGNED
    assignee: str | None = None
    lease_expires_at: datetime | None = None
    source: ItemSource
    media: MediaRef
    #: Captured from the PROJECT at send time. It decides whether `submit` lands in `in_review` or
    #: straight in `accepted`, so it must never be a request field: an annotator who could pass it
    #: would self-accept and walk straight past review — the one guarantee this whole plane exists
    #: to provide.
    review_required: bool = True
    #: Also captured from the project at send time (§4.1 `lease_seconds`). The claim path reads THIS
    #: when the request names no duration, so a claim runs on the project's setting, not the client's default.
    lease_seconds: int = 1800
    #: The version of the project's ontology the item is labeled by: the project's own until somebody starts the item, and
    #: from then on the one it was started with, whatever the project's becomes. Stored once a version and named by the
    #: task's row (`schema.sql`, `ontologies`), and shared by every task read with it, so nobody changes one in place. The
    #: SUBMIT is validated against it, in the store's transition, for any caller. Holding it is what makes the
    #: closed-set label check possible at all — enforcement happens here, so the taxonomy has to be
    #: HERE, or a label outside it would submit and publish.
    ontology: LabelOntology = Field(default_factory=LabelOntology)
    #: PRE-ANNOTATIONS attached at send — Label Studio's "prediction", and deliberately not a draft.
    #: A bulk action ("label these five hundred pages as `letter`") produces suggestions, not work:
    #: a draft is submittable and `save_draft` refuses a task that is not CLAIMED, so writing one as
    #: the other would manufacture work drawn by nobody and walk it into review. Stored here instead,
    #: on the task's own document, so it costs no extra write and cannot be mistaken for an answer.
    #:
    #: Server-written, like every other capture on this model: `send` validates each shape against
    #: THIS project's taxonomy before seeding anything and stamps `source`, so a sender can neither
    #: invent a class nor forge human provenance.
    prediction: list[Shape] = Field(default_factory=list)
    #: Who chose the item for the project (ADR 0027), stamped by the send from the proposal it names and never taken
    #: from the sender; None on an item sent before sends recorded it.
    chosen: Chosen | None = None
    #: Consensus v1: the replica GROUP this item belongs to (the group id shared by its siblings),
    #: or None for an ordinary item. Sibling ids are deterministic (`{group}-r{k}`), which is what
    #: lets the one-replica-per-annotator guard find them without an index.
    replica_of: str | None = None
    #: Everyone who has ever held this task (claimed it, or been assigned it), in the order they first did. A release, a
    #: skip or a lapsed lease clears `assignee` but not this: on a replica it is what keeps a person who saw one
    #: replica's work off every sibling, and it is never trimmed, since it holds each person once.
    holders: list[str] = Field(default_factory=list)
    #: When the item was sent into the project, on the database's clock: stamped by the store's send, never by the sender.
    sent_at: datetime | None = None
    submitted_by: str | None = None
    submitted_at: datetime | None = None
    reviewed_by: str | None = None
    reviewed_at: datetime | None = None
    review_action: ReviewAction | None = None
    review_notes: list[ReviewNote] = Field(default_factory=list)
    transitions: list[Transition] = Field(default_factory=list)
    #: How many of each the document has ALREADY shed to :data:`MAX_TRANSITIONS` /
    #: :data:`MAX_REVIEW_NOTES`. A bounded trail that does not say it is bounded is a trail that
    #: lies: a reader seeing 200 transitions cannot otherwise tell "this task moved 200 times" from
    #: "this task moved 8000 times and you are looking at the last 200".
    transitions_dropped: int = 0
    review_notes_dropped: int = 0
    skipped_reason: str | None = None
    #: The automatic acceptance of the item's proposals (ADR 0031), or None for an item a person decided.
    auto_acceptance: AutoAcceptance | None = None
    #: Why the last save's proposals, though every one met the project's threshold, were not accepted automatically:
    #: what the item's ontology refuses of them, as a submit would say it. None once a save leaves nothing to say.
    auto_refused: str | None = None

    @property
    def stands_behind(self) -> str | None:
        """Who a review of the item may not be by: whoever submitted it, or, for an item a project's automatic acceptance
        took, whoever's save brought the model's proposals (ADR 0031). Nobody checks their own work."""
        if self.submitted_by is not None:
            return self.submitted_by
        acceptance = self.auto_acceptance
        return acceptance.asked_by if acceptance is not None and acceptance.closed_at is None else None

    def trim_history(self) -> None:
        """Shed the oldest history past the caps, counting what went.

        Called from the store's single task-write seam rather than at each `append`, so a future
        append site inherits the bound instead of having to remember it.
        """
        if len(self.transitions) > MAX_TRANSITIONS:
            self.transitions_dropped += len(self.transitions) - MAX_TRANSITIONS
            self.transitions = self.transitions[-MAX_TRANSITIONS:]
        if len(self.review_notes) > MAX_REVIEW_NOTES:
            self.review_notes_dropped += len(self.review_notes) - MAX_REVIEW_NOTES
            self.review_notes = self.review_notes[-MAX_REVIEW_NOTES:]


#: Automatic acceptance's defaults: the score every proposal of an item must meet, and the share of the items it accepts
#: that a person still checks (ADR 0031's reference system checks 1 %).
AUTO_ACCEPT_THRESHOLD: Final = 0.95
AUTO_ACCEPT_SAMPLE_RATE: Final = 0.01

#: A share or a score, 0 to 1, finite.
type Fraction = Annotated[float, Field(ge=0, le=1, allow_inf_nan=False)]


class AutoAccept(BaseModel):
    """A project's automatic acceptance (ADR 0031): whether it is on, the score at or above which every proposal of an item
    must be for the item to be accepted with no person, the share of those items a person still checks, and who last
    changed it and when (the store stamps both on a change; the audit trail keeps every change,
    `ANNOTATION_PROJECT_UPDATE_SETTINGS`)."""

    enabled: bool = False
    threshold: Fraction = AUTO_ACCEPT_THRESHOLD
    sample_rate: Fraction = AUTO_ACCEPT_SAMPLE_RATE
    set_by: str | None = None
    set_at: datetime | None = None


class AutoAcceptChange(BaseModel):
    """A change of a project's automatic acceptance: each part named replaces its value, each absent one is left as it is,
    so a manager who changes the share checked never switches back on what another has just switched off."""

    model_config = {"extra": "forbid"}

    enabled: bool | None = None
    threshold: Fraction | None = None
    sample_rate: Fraction | None = None


class ProjectSettings(BaseModel):
    """A change of a project's settings: each field named replaces its value, each absent one is left as it is.

    The bounds are the create's (`CreateProjectRequest`). When each may change is the store's rule
    (`AnnotatorStore.update_settings`), stated where the app offers them.
    """

    model_config = {"extra": "forbid"}

    title: Annotated[Shown, Field(max_length=TITLE_MAX)] | None = None
    description: Annotated[Text, Field(max_length=DESCRIPTION_MAX)] | None = None
    instructions: Annotated[Text, Field(max_length=INSTRUCTIONS_MAX)] | None = None
    review_required: bool | None = None
    lease_seconds: int | None = Field(default=None, gt=0, le=LEASE_MAX_SECONDS)
    consensus_n: int | None = Field(default=None, ge=1, le=5)
    #: The model that judges this project's submissions, as the deployment's endpoint names it; empty names none.
    judge_model: Annotated[str, Field(max_length=128, pattern=MODEL_PATTERN)] | None = None
    sampling: SamplingStrategy | None = None
    #: The model whose proposals score how sure it is of each item, as the deployment's endpoint names it; empty names none.
    sampling_model: Annotated[str, Field(max_length=128, pattern=MODEL_PATTERN)] | None = None
    #: The parts of the automatic acceptance to change (ADR 0031).
    auto_accept: AutoAcceptChange | None = None


class AnnotationProject(BaseModel):
    """§4.1. `tenant` is the authz parent — the object a role is checked on is `project:<project_id>`, and creating one
    is checked as `can_create_project` on `org:<tenant>`, in the workbench's own store."""

    project_id: str = Field(default_factory=new_id)
    tenant: str
    slug: str
    title: str = ""
    description: str = ""
    #: Annotator-facing labeling instructions (how to label), distinct from `description` (what and
    #: why). Rendered on the detail page and the canvas handoff — the LS-parity "instructions page".
    instructions: str = ""
    state: ProjectState = ProjectState.DRAFT
    review_required: bool = True
    lease_seconds: int = 1800
    #: Consensus v1: how many INDEPENDENT annotators label each sent item. N>1 makes `send` seed N
    #: replica items per source item (`Task.replica_of` groups them); one annotator may hold at
    #: most one replica of a group. The publish emits every accepted replica's rows; which of them
    #: is canonical is the manager's pick (`adjudications`).
    consensus_n: int = Field(default=1, ge=1, le=5)
    #: The whole labeling task definition — taxonomy, per-class tools, attributes and relations.
    #: One document, so the class list a publish names and the rule a submit is judged by cannot
    #: disagree. Captured onto every item at send, and enforcement reads the ITEM's copy, so a
    #: mid-flight edit cannot retroactively invalidate work already in review.
    ontology: LabelOntology = Field(default_factory=LabelOntology)
    skip_policy: SkipPolicy = "requeue_for_others"
    #: The model that judges this project's submissions (ADR 0026), as the deployment's model endpoint names it; empty:
    #: the project has no judge. Read when a judge is asked, never captured on an item: a verdict records the model and
    #: version that gave it.
    judge_model: str = Field(default="", max_length=128, pattern=MODEL_PATTERN)
    #: Which items the queue serves first (ADR 0027, ADR 0034). Read when a listing is ordered and a score is asked, never
    #: captured on an item, so it changes until a publish starts.
    sampling: SamplingStrategy = SamplingStrategy.OFF
    #: The model whose proposals score how sure it is of each item, as the deployment's model endpoint names it; empty:
    #: none. A score records the model that gave it, and one by another model than this counts as no score.
    sampling_model: str = Field(default="", max_length=128, pattern=MODEL_PATTERN)
    #: Whether a model's confident proposals are accepted with no person, and at which score and checked share (ADR 0031).
    #: Off by default. Read when proposals arrive on an item, never captured on it: the item records the setting it was
    #: accepted under (`Task.auto_acceptance`).
    auto_accept: AutoAccept = Field(default_factory=AutoAccept)
    #: Consensus v1's merge step: replica group id → the manager's canonical pick. Pre-publish
    #: metadata (re-pickable while the project is adjudicable); the publish refuses a pick that no
    #: longer names an ACCEPTED replica, and writes none of the picks.
    adjudications: dict[str, Adjudication] = Field(default_factory=dict)
    counts: dict[TaskState, int] = Field(default_factory=dict)
    created_at: datetime | None = None
    created_by: str | None = None
    updated_at: datetime | None = None
    published: PublishRecord | None = None
    publish_error: str | None = None
    #: The idempotency token for the publish saga, minted at the `publish` transition and REUSED by
    #: every retry. It exists so the saga's non-idempotent step — creating the table — becomes
    #: idempotent by key: the table id is derived from it, so a retry after a crash either finds the
    #: table it already created or creates it, but never makes a second one. `PublishRecord.publish_id`
    #: is the same value, copied on success; this field is what a RETRY reads, and it must therefore
    #: outlive a failure rather than being cleared with `publish_error`.
    pending_publish_id: str | None = None
    #: The publish INSTANT, minted with the token and reused by every retry — for the same reason.
    #: `published_at` is written into every published row and into `PublishRecord`, so stamping it
    #: per ATTEMPT would make a retried publish produce different rows than the attempt that crashed,
    #: and the "a replay is byte-identical" property the whole idempotency argument rests on would be
    #: false in exactly the case it is supposed to cover.
    pending_publish_at: datetime | None = None
    #: The TARGET namespace, pinned with the token: the deployment's (`AnnotatorSettings.publish_target`, the organisation's namespace) when the
    #: publish started. The table id derives from it, so a crash-recovered saga reads it here rather than from settings
    #: that may have changed since, and a retry under another target is refused (a different namespace means a
    #: different table id, i.e. a second table for one logical publish).
    pending_target_namespace: str | None = None
    #: Who is driving the publish — re-stated on every `publish` fire (a retry may be driven by
    #: someone else, and `PublishRecord.published_by` should name the person whose action produced
    #: the publish that succeeded). Rows are unaffected: no published column carries this value, so
    #: updating it per retry does not break the byte-identical-replay property.
    pending_publish_by: str | None = None
    #: What the pending publish has written so far, batch by batch: kept across a failure, so the next run of the same
    #: publish resumes at the first batch not written, and cleared when a new publish starts or this one succeeds.
    pending_writes: PublishWrites | None = None
    #: Every publish given up after it failed, oldest first: each partial table it left in the lakehouse, findable here.
    abandoned_publishes: list[AbandonedPublish] = Field(default_factory=list)
    #: Where a manager lets this project's accepted labels be exported besides the lakehouse (ADR 0039); the
    #: exports made to them are rows of their own (:class:`ProjectExport`).
    export_targets: list[ExportTarget] = Field(default_factory=list, max_length=MAX_EXPORT_TARGETS)
    #: The saga's current step while PUBLISHING — A4's "surface where a publish is, not just a
    #: spinner". Written by `note_progress`, cleared when a publish starts (retry) or succeeds; on
    #: `publish_failed` it is KEPT: it names the step that was running when the attempt died.
    publish_progress: str | None = None
    #: When `publish_progress` was last written, on the database's clock: how long a publishing project has shown no
    #: progress, which the Publish screen says.
    publish_progress_at: datetime | None = None

    @property
    def authz_object(self) -> str:
        """The object this project's roles are checked on."""
        return f"project:{self.project_id}"

    @property
    def principals(self) -> set[str]:
        """Everyone the project's own record names: who made it, set its automatic acceptance, picked a replica, published
        it or gave a publish up, and named a target."""
        named = [
            self.created_by,
            self.auto_accept.set_by,
            self.pending_publish_by,
            self.published.published_by if self.published else None,
            *(pick.by for pick in self.adjudications.values()),
            *(publish.abandoned_by for publish in self.abandoned_publishes),
            *(target.added_by for target in self.export_targets),
        ]
        return {principal for principal in named if principal}

    @property
    def org_object(self) -> str:
        """The create-on-parent door: the project's organisation, checked before the child exists."""
        return f"org:{self.tenant}"
