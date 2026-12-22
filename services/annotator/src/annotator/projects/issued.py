"""The proposals the workbench itself asked a model for, and how a saved shape is told to be one of them (ADR 0031).

A model's row is what the annotator issued, never what a client says it is: the assist door records each proposal the
model endpoint answered, under an id it mints (`AnnotatorStore.issue_proposals`), and a save that brings a row naming a
model (`source: model:<name>`) is admitted only where that id was issued on the same item by the same model, at the same
version and score (`admit`). A row that claims a model the workbench never asked is refused at the save door: the
provenance a model's row carries reaches the published labels (`accepted_kind`, `model_id`) and can take an item past
every person (automatic acceptance), so it is not the client's to assert.

What the person may change before saving is the proposal's content: every field a save can set beyond its provenance,
and its shape in one way, a box made a polygon (the canvas's "Convert to polygon"). An admitted row whose content differs
from what was issued, by any field, is a proposal a person changed (`Shape.edited`), which no automatic acceptance takes.
Numbers are compared at the precision the canvas carries them in (float32, its Arrow wire), so a proposal that only
travelled through the canvas is unchanged.
"""

from __future__ import annotations

import struct
from collections.abc import Mapping, Sequence
from datetime import datetime
from http import HTTPStatus

from pydantic import BaseModel, Field

from annotator.projects.models import MODEL_SOURCE, Shape, ShapeType
from workbench.exceptions import DomainError


class IssuedProposal(BaseModel):
    """One proposal as the model endpoint answered it on an item, under the id the annotator minted for it."""

    proposal_id: str
    #: The answer it came in: an item is the model's to accept only with every proposal of each answer it holds.
    answer_id: str
    model: str
    version: str
    score: float
    shape_type: ShapeType
    label: str = ""
    text: str = ""
    x: float = 0.0
    y: float = 0.0
    width: float = 0.0
    height: float = 0.0
    polygon: list[float] = Field(default_factory=list)


class ForgedProposal(DomainError):
    """A saved row names a model the workbench did not ask for it on this item, or not at that version or score."""

    status_code = HTTPStatus.UNPROCESSABLE_ENTITY
    title = "Unprocessable Content"


def _f32(value: float) -> float:
    return struct.unpack("f", struct.pack("f", value))[0]


def _content(shape: Shape) -> tuple[object, ...]:
    """Everything a save can say of a row beyond whose it is and how sure: what the model answered, compared field by
    field. An absent number is the 0 the canvas sends, an absent string the empty one, a span's absent offset -1."""
    numbers = (shape.x, shape.y, shape.width, shape.height, shape.rotation, *shape.polygon)
    return (
        shape.shape_type,
        shape.label or "",
        shape.text or "",
        shape.mask or "",
        shape.mask_height,
        shape.mask_width,
        shape.group or "",
        shape.parent_id or "",
        -1 if shape.char_start is None else shape.char_start,
        -1 if shape.char_end is None else shape.char_end,
        shape.difficult,
        tuple(sorted(shape.attributes.items())),
        len(shape.polygon),
        # Whole units in the item's one base, compared exactly. A model is asked about a picture only (`assist`), so what
        # it answered has no time, and a saved row that has one is a row the model did not answer.
        (shape.time_start, shape.time_end, shape.time_base),
        *(_f32(n or 0.0) for n in numbers),
    )


def answered(issued: IssuedProposal) -> Shape:
    """The row the model answered: what it proposed, every other field absent."""
    return Shape(
        shape_id=issued.proposal_id, shape_type=issued.shape_type, label=issued.label, text=issued.text, x=issued.x, y=issued.y,
        width=issued.width, height=issued.height, polygon=issued.polygon,
    )  # fmt: skip


def claims_a_model(shape: Shape) -> bool:
    return (shape.source or "").startswith(MODEL_SOURCE)


def admit(shapes: Sequence[Shape], issued: Mapping[str, IssuedProposal], *, now: datetime) -> list[Shape]:
    """``shapes``, the rows a save brings that name a model, each checked against what was issued under its id: refused
    (`ForgedProposal`) where nothing was, or another model, version, score or shape (a person's polygon made of the
    model's box is no other shape); marked a proposal a person changed where its content is not what the model answered."""
    admitted: list[Shape] = []
    for shape in shapes:
        record = issued.get(shape.shape_id)
        model = (shape.source or "").removeprefix(MODEL_SOURCE)
        if (
            record is None
            or record.model != model
            or record.version != shape.model_version
            or shape.confidence is None
            or _f32(record.score) != _f32(shape.confidence)
            or (record.shape_type != shape.shape_type and (record.shape_type, shape.shape_type) != ("bbox", "polygon"))
        ):
            raise ForgedProposal(
                f"annotation {shape.shape_id} names the model {model or '(none)'}, which the workbench did not ask for it on this item: "
                "a model's row is one assist answered here, saved under the id it gave"
            )
        changed = _content(shape) != _content(answered(record))
        # A row already marked (a revert bringing it back as it was) is kept exactly as it was.
        admitted.append(shape.model_copy(update={"edited": True, "updated_at": now}) if changed and not shape.edited else shape)
    return admitted
