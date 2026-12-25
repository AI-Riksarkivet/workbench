"""A task's work in progress as the canvas reads and changes it: its draft's shapes as rows, and a save applied to them.

Pure: no store and no request. The doors (`annotator.annotations.wire`, `.save`, `.tags`) run these on the draft the
store's transaction read (`annotator.state.store.AnnotatorStore.change_draft`), so a change is judged and written on
rows that cannot move under it.

A save names rows by id, and every id it edits, moves or deletes must be one of the task's draft: one that is not is
refused with the ids it named (404), and nothing is written. A new shape takes an id of its own (409 when the draft
holds it). The server stamps who wrote each touched row and when; the caller's claim to either is never read.
"""

from __future__ import annotations

import json
from datetime import datetime
from typing import Final, Literal

import pyarrow as pa

from annotator.annotations.schema import EMPTY_SCHEMA, NewAnnotation, SaveAnnotations
from annotator.annotations.unit import Unit
from annotator.item_time import held_to, in_item_base
from annotator.projects.models import MODEL_SOURCE, PROPOSED, Draft, Link, Shape
from annotator.text import MAX_METADATA, embedded_json
from workbench.exceptions import ConflictError, NotFoundError, ValidationError
from workbench.media_time import TimeBase


#: The wire table's metadata key naming the item's time base, ``num/den``; absent when none is known.
WIRE_TIME_BASE: Final = b"time_base"

#: How many ids a refusal names: enough to find them, bounded so a refusal is never as large as the save.
NAMED_IDS: Final = 20


def attributes_of(metadata: str) -> dict[str, str]:
    """The ontology's attribute map a row's ``metadata`` JSON carries: an object, its values as strings (a number or a
    boolean spelled as JSON is the same value), nested values as their JSON text.

    Raises:
        ValidationError: ``metadata`` is not a JSON object, or nests deeper than `annotator.text.MAX_JSON_DEPTH`.
    """
    try:
        parsed = embedded_json(metadata, max_chars=MAX_METADATA) if metadata else {}
    except ValueError as exc:
        raise ValidationError(f"metadata {exc}") from exc
    if not isinstance(parsed, dict):
        raise ValidationError("metadata is a JSON object of attributes")
    return {str(k): v if isinstance(v, str) else ("" if v is None else json.dumps(v, separators=(",", ":"))) for k, v in parsed.items()}


def _metadata(attributes: dict[str, str]) -> str:
    return json.dumps(attributes, separators=(",", ":"), sort_keys=True)


#: What a person does with every proposal of an item at once.
type SettleAction = Literal["keep", "remove"]


def _new_shape(row: NewAnnotation, time_base: TimeBase | None, *, author: str, now: datetime) -> Shape:
    """The shape a save adds, the person saving it its reviewer and no label a model accepted: so also one a person
    brings back (the canvas's undo of a delete), who stands behind it now. Its first ``created_at`` and its ``difficult``
    are the store's to restore from the work's history (`AnnotatorStore.change_draft`'s ``brought_back``)."""
    return Shape(
        shape_id=row.id,
        shape_type=row.shape_type,
        x=row.x,
        y=row.y,
        width=row.width,
        height=row.height,
        rotation=row.rotation,
        polygon=list(row.polygon),
        time_start=row.time_start,
        time_end=row.time_end,
        time_base=time_base,
        parent_id=row.parent_id or None,
        char_start=row.char_start if row.char_start >= 0 else None,
        char_end=row.char_end if row.char_end >= 0 else None,
        mask=row.mask or None,
        mask_height=row.mask_height,
        mask_width=row.mask_width,
        label=row.label,
        text=row.text,
        attributes=attributes_of(row.metadata),
        group=row.group or None,
        source=row.source,
        model_version=row.model_version,
        confidence=row.confidence,
        uncertainty=row.uncertainty,
        status=row.status,
        reviewer=author,
        created_at=now,
        updated_at=now,
    )


def _refuse_unheld(ids: set[str], held: dict[str, Shape]) -> None:
    if unknown := sorted(ids - held.keys()):
        raise NotFoundError(f"annotation(s) {unknown[:NAMED_IDS]} are not this task's rows of its unit")


#: What a person changes of a row beyond keeping or turning it down: a model's row whose any of these a person changed is
#: a proposal they changed (`Shape.edited`).
_CONTENT: Final = (
    "shape_type",
    "label",
    "text",
    "attributes",
    "group",
    "x",
    "y",
    "width",
    "height",
    "polygon",
    "time_start",
    "time_end",
    "time_base",
    "char_start",
    "char_end",
)


def _content(shape: Shape) -> tuple[object, ...]:
    return tuple(getattr(shape, field) for field in _CONTENT)


def apply_save(draft: Draft | None, body: SaveAnnotations, *, author: str, now: datetime, time_base: TimeBase | None) -> tuple[list[Shape], list[Link]]:
    """The draft's shapes and links once ``body`` is applied to them. A time the save writes is in ``time_base``, the
    item's (`annotator.item_time.held_to`).

    Raises:
        UndeclaredTimeBase: The save writes a time, and the item's dataset declares no time base.
        ForeignTimeBase: The save states a time base other than the item's.
        NotFoundError: The save edits, moves or deletes an id the draft does not hold.
        ConflictError: A new shape names an id the draft holds.
        ValidationError: A metadata edit is not a JSON object, a shape that is neither a box nor a polygon is made one of
            them, a polygon is made on fewer than three points, or a link names a shape the draft will not hold.
    """
    held_before = {s.shape_id: s for s in (draft.shapes if draft else [])}
    shapes = {sid: s.model_copy() for sid, s in held_before.items()}
    links = list(draft.links) if draft else []
    if held := sorted({i.id for i in body.inserts} & shapes.keys()):
        raise ConflictError(f"annotation(s) {held[:NAMED_IDS]} already exist: a new shape takes an id of its own")
    # New shapes first: the canvas sends a shape drawn and then moved, relabelled or deleted before the save as its
    # insert and those changes together, by its new id.
    for row in body.inserts:
        base = None if row.time_start is None else held_to(row.time_base, time_base, what=f"new annotation {row.id}")
        shapes[row.id] = _new_shape(row, base, author=author, now=now)
    named = {e.id for e in body.edits} | {g.id for g in body.geometry} | {t.id for t in body.temporal} | {s.id for s in body.spans} | set(body.deletes)
    _refuse_unheld(named, shapes)

    touched: set[str] = set()
    for edit in body.edits:
        shape = shapes[edit.id]
        if edit.status == PROPOSED and not (shape.source or "").startswith(MODEL_SOURCE):
            raise ValidationError(f"annotation {edit.id} is a person's: only a model's shape is a proposal")
        for field in ("label", "status", "text", "group"):
            value = getattr(edit, field)
            if value is not None:
                setattr(shape, field, value)
        if edit.metadata is not None:
            shape.attributes = attributes_of(edit.metadata)
        if edit.shape_type is not None:
            if shape.shape_type not in ("bbox", "polygon"):
                raise ValidationError(f"annotation {edit.id} is a {shape.shape_type}: only a box can be made a polygon, and only a polygon a box")
            shape.shape_type = edit.shape_type
        touched.add(edit.id)
    for move in body.geometry:
        shape = shapes[move.id]
        shape.x, shape.y, shape.width, shape.height, shape.polygon = move.x, move.y, move.width, move.height, list(move.polygon)
        touched.add(move.id)
    # Judged on the outline the row is left with, whether this save sent it or the row held it.
    for made in (edit.id for edit in body.edits if edit.shape_type == "polygon"):
        if (points := len(shapes[made].polygon) // 2) < 3:
            raise ValidationError(f"annotation {made} needs at least three points to be a polygon, and has {points}")
    for stretch in body.temporal:
        shape = shapes[stretch.id]
        base = held_to(stretch.time_base, time_base, what=f"annotation {stretch.id}'s new time")
        shape.time_start, shape.time_end, shape.time_base = stretch.time_start, stretch.time_end, base
        touched.add(stretch.id)
    for span in body.spans:
        shapes[span.id].char_start, shapes[span.id].char_end = span.char_start, span.char_end
        touched.add(span.id)
    for shape_id in touched:
        shape = shapes[shape_id]
        if (prior := held_before.get(shape_id)) is not None and (shape.source or "").startswith(MODEL_SOURCE) and _content(shape) != _content(prior):
            # A model's row a person changed is theirs: a proposal they changed, and no longer a label the model accepted.
            shape.edited, shape.auto_accepted = True, False
        shape.reviewer, shape.updated_at = author, now

    gone = set(body.deletes)
    for shape_id in gone:
        del shapes[shape_id]

    if body.links is not None:
        links = list({(link.name, link.from_shape, link.to_shape): link.stored() for link in body.links}.values())
        if dangling := sorted({end for link in links for end in (link.from_shape, link.to_shape)} - shapes.keys()):
            raise ValidationError(f"link(s) name shape(s) {dangling[:NAMED_IDS]} this task's work does not hold")
    else:
        # A deleted shape's links go with it.
        links = [link for link in links if link.from_shape not in gone and link.to_shape not in gone]
    return list(shapes.values()), links


def settle_proposals(draft: Draft | None, action: SettleAction, *, author: str, now: datetime) -> tuple[list[Shape], list[Link], int]:
    """The draft's shapes and links once every proposal in it is kept or removed, and how many there were.

    Kept, a proposal becomes a label the person stands behind (`accepted`, with them as its reviewer) and still names
    the model that made it, its version and its score. Removed, it goes with its links.
    """
    shapes = [s.model_copy() for s in (draft.shapes if draft else [])]
    links = list(draft.links) if draft else []
    proposed = {s.shape_id for s in shapes if s.status == PROPOSED}
    if action == "remove":
        return (
            [s for s in shapes if s.shape_id not in proposed],
            [k for k in links if k.from_shape not in proposed and k.to_shape not in proposed],
            len(proposed),
        )
    for shape in shapes:
        if shape.shape_id in proposed:
            shape.status, shape.reviewer, shape.updated_at = "accepted", author, now
    return shapes, links, len(proposed)


def _id_type(value: str | int) -> pa.DataType:
    if isinstance(value, str):
        return pa.string()
    return pa.int64() if value < 2**63 else pa.uint64()


def wire_table(unit: Unit, task_id: str, draft: Draft | None, time_base: TimeBase | None) -> pa.Table:
    """The draft's shapes as the rows the canvas reads: the unit's identity columns, then `EMPTY_SCHEMA`'s, under its
    schema metadata. A row's ``links`` are the links leaving it.

    ``time_base`` is the item's (`annotator.item_time`): each timed row is read in it, and it rides the metadata as
    ``time_base`` (``num/den``), so the canvas counts frames or samples in the one base its dataset declares and draws
    nothing a save could not keep. Absent, the item has none known, and its labels cannot be timed."""
    metadata = {**(EMPTY_SCHEMA.metadata or {})}
    if time_base is not None:
        metadata[WIRE_TIME_BASE] = f"{time_base.num}/{time_base.den}".encode()
    schema = pa.schema([*(pa.field(name, _id_type(value)) for name, value in unit.values.items()), *EMPTY_SCHEMA], metadata=metadata)
    shapes = [in_item_base(s, time_base) for s in (draft.shapes if draft else [])]
    outgoing: dict[str, list[dict[str, str]]] = {}
    for link in draft.links if draft else []:
        outgoing.setdefault(link.from_shape, []).append({"name": link.name, "to_shape": link.to_shape})
    rows = [
        {
            **unit.values,
            "id": s.shape_id,
            "task_id": task_id,
            "shape_type": s.shape_type,
            "x": s.x,
            "y": s.y,
            "width": s.width,
            "height": s.height,
            "rotation": s.rotation,
            "polygon": s.polygon,
            "time_start": s.time_start,
            "time_end": s.time_end,
            "time_base_num": s.time_base.num if s.time_base else None,
            "time_base_den": s.time_base.den if s.time_base else None,
            "text": s.text or "",
            "parent_id": s.parent_id or "",
            "char_start": -1 if s.char_start is None else s.char_start,
            "char_end": -1 if s.char_end is None else s.char_end,
            "label": s.label or "",
            "status": s.status,
            "source": s.source or "",
            "reviewer": s.reviewer,
            "confidence": s.confidence,
            "uncertainty": s.uncertainty,
            "model_version": s.model_version,
            "auto_accepted": s.auto_accepted,
            "group": s.group or "",
            "difficult": s.difficult,
            "links": json.dumps(outgoing.get(s.shape_id, []), separators=(",", ":")),
            "mask": s.mask or "",
            "mask_height": s.mask_height,
            "mask_width": s.mask_width,
            "metadata": _metadata(s.attributes),
            "created_at": s.created_at,
            "updated_at": s.updated_at,
        }
        for s in shapes
    ]
    return pa.Table.from_pylist(rows, schema=schema)


__all__ = ["WIRE_TIME_BASE", "apply_save", "attributes_of", "wire_table"]
