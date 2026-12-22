"""The annotations CONTRACT — the canvas's request/response models and the columns of the rows it reads.

One place for the shapes every annotations module shares. ``EMPTY_SCHEMA`` is the columns of the Arrow stream the
canvas reads a unit's work in (`annotator.annotations.wire`), built from the task's draft
(`annotator.annotations.work.wire_table`), with the unit's identity columns before them.
"""

from __future__ import annotations

from typing import Annotated, Literal, Self

import pyarrow as pa
from pydantic import BaseModel, ConfigDict, Field, model_validator
from pydantic import ValidationError as PydanticValidationError

from annotator.projects.label_format import class_type, format_metadata, mask_type
from annotator.projects.masks import check_mask_fields
from annotator.projects.models import MODEL_SOURCE, PROPOSED, Link, ShapeType
from annotator.text import MAX_ID, MAX_MASK, MAX_METADATA, MAX_TEXT, Id, Name, Text
from workbench.media_time import Term, TimeBase, Unit


#: An annotation's id, and either end of a link, which names one: the canvas mints ids of a few dozen characters, a chunk
#: tag's id names its document, its keys and its percent-encoded label (`annotator.annotations.tags.tag_id`), and an
#: import carries the ids another tool minted. One bound for every door that takes a shape id (`annotator.text.MAX_ID`).
MAX_ID_LENGTH = MAX_ID

#: A track's group: the canvas mints a dozen characters (`trk-` and a base-36 number).
MAX_GROUP_LENGTH = 128

#: The rows one save may name, every list counted: an autosave carries what changed since the last one, a few dozen
#: rows, and a bulk load is an import, which has its own door. Bounds the change one request applies to a draft.
MAX_SAVE_ROWS = 5000

#: The links one save may state: the whole set of the item's relations, which a person draws one by one.
MAX_SAVE_LINKS = 5000

RowId = Annotated[Text, Field(min_length=1, max_length=MAX_ID_LENGTH)]
#: A tag's label: a class name, as long as a sender's prediction label may be.
Label = Annotated[Text, Field(min_length=1, max_length=128)]
Group = Annotated[Text, Field(max_length=MAX_GROUP_LENGTH)]
#: The largest offset the table's `char_start`/`char_end` (int32) holds.
INT32_MAX = 2**31 - 1
#: A character of a row's text, in code points from its start: what the canvas sends and Python slices by.
Offset = Annotated[int, Field(ge=0, le=INT32_MAX)]

#: Every number a saved row carries is finite: a NaN or an infinity read back breaks every reader of the table.
FINITE = ConfigDict(allow_inf_nan=False)


def _ends_after_it_starts(time_start: int, time_end: int) -> None:
    if time_end < time_start:
        raise ValueError(f"time_end {time_end} is before time_start {time_start}")


def time_base_of(num: int | None, den: int | None) -> TimeBase | None:
    """The time base a row's two columns name, or None for a row with no time.

    Raises:
        ValueError: One of the two is given without the other, or they are not in lowest terms.
    """
    if num is None and den is None:
        return None
    if num is None or den is None:
        raise ValueError("a time base is time_base_num and time_base_den, both or neither")
    try:
        return TimeBase(num=num, den=den)
    except PydanticValidationError as exc:
        raise ValueError(f"time base {num}/{den}: {exc.errors()[0]['msg']}") from exc


def _a_range(char_start: int, char_end: int) -> None:
    if char_end < char_start:
        raise ValueError(f"char_end {char_end} is before char_start {char_start}")


#: What a row's status may be: a person's or a kept label (`accepted`), one a reviewer looked at (`reviewed`) or turned
#: down (`rejected`), or a model's proposal nobody settled (`prediction`). Closed, so the rule that an item holding a
#: proposal is not submitted cannot be passed by another spelling.
type RowStatus = Literal["accepted", "reviewed", "rejected", "prediction"]

#: The fields a reviewer may edit — the local-first review overlay flushed on save.
#: Only these are patched; geometry + provenance columns are carried forward from the
#: current row, so a partial edit never wipes a shape. ``metadata`` is the per-row
#: ATTRIBUTES carrier: a JSON object of ``{attribute name: value-as-string}``, the same
#: flat map the ontology's typed attributes are validated from at submit. ``shape_type``
#: makes a box a polygon or a polygon a box, and no other shape anything else.
EDITABLE_FIELDS = ("label", "status", "text", "group", "reviewer", "metadata", "shape_type")


class AnnotationEdit(BaseModel):
    """One reviewed annotation: its id + only the fields that changed."""

    id: RowId
    label: Annotated[Text, Field(max_length=128)] | None = None
    status: RowStatus | None = None
    text: Annotated[Text, Field(max_length=MAX_TEXT)] | None = None
    group: Group | None = None
    reviewer: Name | None = None
    metadata: Annotated[Text, Field(max_length=MAX_METADATA)] | None = None
    #: A box made a polygon (the canvas's "Convert to polygon"), or a polygon made a box, which is how that is undone. A
    #: polygon's points are the ones the same save's ``geometry`` gives it, else the ones the row holds.
    shape_type: Literal["bbox", "polygon"] | None = None


class NewAnnotation(BaseModel):
    """A newly drawn shape. Geometry + attributes; the chunk identity columns are
    stamped server-side from the route keys, so the client sends only shape data.
    A human-drawn shape is ``accepted`` by construction, ``source=human``. These
    defaults are ALSO the row defaults for server-minted rows (chunk tags), so the
    contract lives in one model."""

    model_config = FINITE

    id: RowId
    #: The canonical vocabulary only (the canvas maps its tools' names into it, `@workbench/labeling/shape-types`): a
    #: draft holds no shape the submit, the ontology and the publish do not speak.
    shape_type: ShapeType
    x: float = 0.0
    y: float = 0.0
    width: float = 0.0
    height: float = 0.0
    rotation: float = 0.0
    polygon: list[float] = Field(default_factory=list)
    #: WHEN, on a recording or a film: its first and last unit (a frame, a sample), both or neither: a shape on a picture
    #: or a text has no time. The units are the item's, whose time base its dataset declares (`annotator.item_time`); a
    #: client need not state it, and one it states, ``time_base_num / time_base_den`` seconds, must be the item's.
    time_start: Unit | None = None
    time_end: Unit | None = None
    time_base_num: Term | None = None
    time_base_den: Term | None = None
    text: Annotated[Text, Field(max_length=MAX_TEXT)] = ""
    label: Annotated[Text, Field(max_length=128)] = ""
    status: RowStatus = "accepted"
    source: Name = "human"
    group: Group = ""
    #: A brush mask's run lengths in COCO's compressed string, over a picture of `mask_height` rows and `mask_width`
    #: columns (`annotator.projects.masks`); empty, with neither side, on any other row.
    mask: Annotated[Text, Field(max_length=MAX_MASK)] = ""
    mask_height: int | None = None
    mask_width: int | None = None
    #: The TEXTUAL facet — a span INTO another row's ``text`` (token classification, the value half
    #: of KIE). Sentinels match the client's ``makeInsertRow``: empty/-1 on every non-span row, so a
    #: default never fakes a zero-length span at offset 0. These MUST be declared here even though
    #: the table schema already carries the columns: pydantic ignores unknown payload fields, so an
    #: undeclared field is not a 422 — it is a column that silently lands null. Text spans shipped
    #: exactly that way: rendered from the client overlay, saved, and read back pointing at nothing.
    parent_id: Id = ""
    char_start: Annotated[int, Field(ge=-1, le=INT32_MAX)] = -1
    char_end: Annotated[int, Field(ge=-1, le=INT32_MAX)] = -1
    #: Per-row ATTRIBUTES — the ontology's typed per-class fields (`reading order`, `script`,
    #: `damaged`…), as a JSON object of string values (the submit validator parses int/bool/enum
    #: from strings). ``{}`` rather than ``""``: the column is `pa.json_()` and an empty string is
    #: not valid JSON.
    metadata: Annotated[Text, Field(max_length=MAX_METADATA)] = "{}"
    #: The active-learning scores a PREDICTION row carries (the review queue ranks by them). None —
    #: the human-drawn default — lands as null: a person's shape has no model score, and inventing
    #: one (1.0 "confidence") would let human rows shuffle into the model-ranked half of the queue.
    confidence: float | None = None
    uncertainty: float | None = None
    #: Which version of the model made the row. A model's row (`source: model:<name>`) names that model's version and
    #: its score whatever its status, and only a model's row is a proposal (`status: prediction`); a row a person drew
    #: names no version.
    model_version: Name | None = None

    @model_validator(mode="after")
    def _a_proposal_says_what_made_it(self) -> Self:
        from_model = self.source.startswith(MODEL_SOURCE)
        if self.status == PROPOSED and not from_model:
            raise ValueError("a proposal names the model that made it (source model:<name>)")
        if from_model and not (self.model_version and self.confidence is not None):
            raise ValueError("a model's row names the model's version and its score")
        if self.model_version is not None and not from_model:
            raise ValueError("only a model's row names a model version")
        return self

    @model_validator(mode="after")
    def _a_mask_covers_its_picture(self) -> Self:
        check_mask_fields(self.mask, self.mask_height, self.mask_width)
        return self

    @property
    def time_base(self) -> TimeBase | None:
        """The time base the row names, once its validators passed."""
        return time_base_of(self.time_base_num, self.time_base_den)

    @model_validator(mode="after")
    def _a_stretch_ends_after_it_starts(self) -> Self:
        base = time_base_of(self.time_base_num, self.time_base_den)
        if (self.time_start is None) != (self.time_end is None):
            raise ValueError("a shape's time is time_start and time_end, both or neither")
        if base is not None and self.time_start is None:
            raise ValueError("a shape with no time states no time base")
        if self.time_start is not None and self.time_end is not None:
            _ends_after_it_starts(self.time_start, self.time_end)
        # -1 on both ends is a row that is no span; a span's range is two offsets, the end not before the start.
        if (self.char_start, self.char_end) != (-1, -1):
            if self.char_start < 0 or self.char_end < 0:
                raise ValueError(f"a span's range is two offsets, not ({self.char_start}, {self.char_end})")
            _a_range(self.char_start, self.char_end)
        return self


class GeometryEdit(BaseModel):
    """A moved/resized EXISTING shape — spatial geometry only, keyed by id (canvas drag)."""

    model_config = FINITE

    id: RowId
    x: float
    y: float
    width: float
    height: float
    polygon: list[float] = Field(default_factory=list)


class TemporalEdit(BaseModel):
    """A moved or resized stretch of a recording or a film: its first and last unit of the item, keyed by id (a region's
    edge dragged, a keyframe moved). A time base it states must be the item's (`annotator.item_time`)."""

    id: RowId
    time_start: Unit
    time_end: Unit
    time_base_num: Term | None = None
    time_base_den: Term | None = None

    @property
    def time_base(self) -> TimeBase | None:
        """The time base the edit states, if it states one."""
        return time_base_of(self.time_base_num, self.time_base_den)

    @model_validator(mode="after")
    def _a_stretch_ends_after_it_starts(self) -> Self:
        time_base_of(self.time_base_num, self.time_base_den)
        _ends_after_it_starts(self.time_start, self.time_end)
        return self


class SpanEdit(BaseModel):
    """A re-anchored TEXT SPAN — its offsets only, keyed by id.

    Exists for the transcription-edit remap: correcting a parent's text shifts the text under
    every span anchored to it, and the client recomputes each span's `[start, end)` to follow.
    Offsets are deliberately NOT in `EDITABLE_FIELDS` — a free-form field edit of a char offset
    is a corruption vector; this channel is the one legal writer, mirroring `TemporalEdit`."""

    id: RowId
    char_start: Offset
    char_end: Offset

    @model_validator(mode="after")
    def _a_range_ends_after_it_starts(self) -> Self:
        _a_range(self.char_start, self.char_end)
        return self


class LinkIn(BaseModel):
    """A link as a save states it: the stored `Link`, held to the bounds of what comes in."""

    name: Name
    from_shape: RowId
    to_shape: RowId

    def stored(self) -> Link:
        return Link(name=self.name, from_shape=self.from_shape, to_shape=self.to_shape)


class SaveAnnotations(BaseModel):
    """The change a Save makes to one unit's work, applied to the task's draft in one transaction: field edits, newly
    drawn shapes, moved geometry, resized times, re-anchored spans, deleted ids and, when the relations changed, the
    whole set of the item's links.

    ``base_version`` is the draft's revision the client loaded (0 before the first save): the save 409s when the
    task's work moved underneath it (another tab, a reviewer).
    """

    edits: list[AnnotationEdit] = Field(default_factory=list)
    inserts: list[NewAnnotation] = Field(default_factory=list)
    geometry: list[GeometryEdit] = Field(default_factory=list)
    temporal: list[TemporalEdit] = Field(default_factory=list)
    spans: list[SpanEdit] = Field(default_factory=list)
    deletes: list[RowId] = Field(default_factory=list)
    #: The item's links after this save, all of them, or None to leave them as they are (a deleted shape's links go
    #: with it either way).
    links: list[LinkIn] | None = Field(default=None, max_length=MAX_SAVE_LINKS)
    base_version: int | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def _bounded(self) -> Self:
        rows = len(self.edits) + len(self.inserts) + len(self.geometry) + len(self.temporal) + len(self.spans) + len(self.deletes)
        if rows > MAX_SAVE_ROWS:
            raise ValueError(f"a save names {rows} rows, and one names at most {MAX_SAVE_ROWS}: save more often, or import")
        ids = [i.id for i in self.inserts]
        if len(set(ids)) != len(ids):
            raise ValueError("two new shapes in one save carry the same id")
        return self


class SaveResult(BaseModel):
    """One save. ``saved`` counts the rows it touched (edits, inserts and deletes); ``version`` is the draft's revision
    it wrote."""

    saved: int
    version: int
    #: What the project's automatic acceptance did with the model's proposals the save brought (ADR 0031): the item was
    #: `accepted` with no person, or drawn for a person's `check` and handed to review; None when it stays with its holder.
    automatic: Literal["accepted", "check"] | None = None
    #: Why the model's proposals the save brought, every one meeting the project's threshold, were not accepted
    #: automatically: what the item's ontology refuses of them, as a submit would say it. None otherwise.
    automatic_refused: str | None = None


class TagWrite(BaseModel):
    """One unit + the tag labels to set on it. ``keys`` are the NON-doc identity fields, positional — they pair with
    ``descriptor.identity.key_fields`` minus the doc key (a chunk tag sends ``keys=[speech_id, chunk_id]``)."""

    doc_id: Id
    keys: list[int] = Field(default_factory=list, max_length=16)
    labels: list[Label] = Field(default_factory=list, max_length=MAX_SAVE_ROWS)


class TagBatch(BaseModel):
    """A workflow's tags of a task's item, written as tag rows into the task's draft in ONE save. ``removes`` untags
    (deletes the deterministic tag rows). Author is stamped server-side; ``source``/``status`` are fixed for a human
    set. ``base_version`` is optional: an add never overwrites a row (it is insert-if-absent) and a removal names its
    row by its deterministic id."""

    adds: list[TagWrite] = Field(default_factory=list, max_length=MAX_SAVE_ROWS)
    removes: list[TagWrite] = Field(default_factory=list, max_length=MAX_SAVE_ROWS)
    base_version: int | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def _bounded(self) -> Self:
        # Each label of each write is a row the batch writes or removes, counted as a save counts its rows.
        rows = sum(len(w.labels) for w in [*self.adds, *self.removes])
        if rows > MAX_SAVE_ROWS:
            raise ValueError(f"a tag batch names {rows} tag rows, and one names at most {MAX_SAVE_ROWS}")
        return self


#: The columns of a unit's work as the canvas reads it (`annotator.annotations.work.wire_table`), aligned to the
#: engine's reader, with the active-learning columns (confidence/uncertainty/source/model_version) so a model's
#: proposals round-trip and the review queue can rank by them. ``links`` carries each row's outgoing relations
#: (``[{"name", "to_shape"}]``, the shape an import reads back) and ``metadata`` its attributes, both as JSON. Its
#: schema metadata names the label format's version (`annotator.projects.label_format`), which the canvas checks.
EMPTY_SCHEMA = pa.schema(
    [
        ("id", pa.string()),
        # The task whose work the row is: a unit several tasks hold (a consensus item's replicas, each an annotator's
        # own) is each one's work apart, its own draft.
        ("task_id", pa.string()),
        ("shape_type", pa.string()),
        ("x", pa.float32()),
        ("y", pa.float32()),
        ("width", pa.float32()),
        ("height", pa.float32()),
        ("rotation", pa.float32()),
        ("polygon", pa.list_(pa.float32())),
        # temporal facet — a region of a recording, a keyframe or a shape pinned to a frame of a film: its first and last
        # unit (a frame, a sample) and the item's time base, one unit being `time_base_num / time_base_den` seconds; all
        # four null on a row with no time (`workbench.media_time`).
        ("time_start", pa.int64()),
        ("time_end", pa.int64()),
        ("time_base_num", pa.int32()),
        ("time_base_den", pa.int32()),
        ("text", pa.string()),
        # TEXTUAL facet — a span INTO another row's `text`: `parent_id` is the row the span sits inside, by ID, never an
        # index (rows renumber on every reload), and -1 on both offsets is a row that is no span.
        ("parent_id", pa.string()),
        ("char_start", pa.int32()),
        ("char_end", pa.int32()),
        # The class, a dictionary of its names (`annotator.projects.label_format.class_type`).
        ("label", class_type()),
        ("status", pa.string()),
        ("source", pa.string()),
        ("reviewer", pa.string()),
        ("confidence", pa.float32()),
        ("uncertainty", pa.float32()),
        ("model_version", pa.string()),
        # The mark of a label a model's proposal became with no person (ADR 0031, `Shape.auto_accepted`): the row's
        # `source`, `model_version` and `confidence` say which model, at which version and score.
        ("auto_accepted", pa.bool_()),
        ("group", pa.string()),
        ("difficult", pa.bool_()),
        # JSON, never an empty string (which is not JSON): `[]` for a row with no links, `{}` for one with no
        # attributes.
        ("links", pa.json_()),
        # A brush mask: its run lengths (label format 4, `annotator.projects.masks`) and the height and width of the
        # picture they cover; null on every other row.
        ("mask", mask_type()),
        ("mask_height", pa.int32()),
        ("mask_width", pa.int32()),
        ("metadata", pa.json_()),
        # row lifecycle — stamped server-side: both at row birth, updated_at again on every edit.
        ("created_at", pa.timestamp("us", tz="UTC")),
        ("updated_at", pa.timestamp("us", tz="UTC")),
    ],
    metadata=format_metadata(),
)
