"""Annotation import — bring labels made elsewhere into a task's draft.

ONE format: **Arrow IPC matching the annotations schema**. Not a parser zoo.

The tempting design was to accept COCO, YOLO and Label Studio JSON directly, and it is wrong. The
estate already HAS a canonical annotation format — `annotations/schema.py`'s `EMPTY_SCHEMA` — and it
is the contract the canvas reads, the draft validates and the publish writes. Three parsers inside
the service would be three things that rot, each with its own edge cases and its own tests, to
produce something the schema already describes. Converting COCO or YOLO into the canonical schema is
a ``scripts/`` concern: the repo's own convention for one-shot tooling, replaceable without touching
the service and testable on its own.

Bytes, not a table reference. The whole point is data that is NOT yet in the lakehouse — a governed
Lance table is a different and easier case that needs no import at all — so the transport is Arrow
IPC, the form every bulk body the workbench takes has.

**Where it lands, and why that is not the annotations table.** An imported label is unreviewed work,
and the draft is where unreviewed work lives. Landing it in the draft means it reaches the table
through the ordinary submit → accept → publish path, so an imported label earns exactly the same
provenance as a drawn one instead of appearing in the lakehouse having been seen by nobody.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import pyarrow as pa
import pydantic

from annotator.annotations.schema import time_base_of
from annotator.arrow_body import decode_arrow_stream_or_file
from annotator.item_time import held_to
from annotator.projects.masks import check_mask_fields
from annotator.projects.models import Link, Shape
from annotator.projects.ontology import ShapeLike, membership_violation
from annotator.text import MAX_ID, MAX_MASK, MAX_METADATA, MAX_NAME, embedded_json
from workbench.arrow_ipc import ArrowBodyError
from workbench.exceptions import ValidationError


if TYPE_CHECKING:
    from annotator.projects.ontology import LabelOntology
    from workbench.media_time import TimeBase


#: Foreign shape names → the canonical vocabulary the draft, ontology and published table speak.
#: Even ONE format needs this: rows written by older tooling carry `rectangle`, a name neither the
#: service (`bbox`) nor the canvas accepts, and a row that silently keeps it is a row the canvas
#: cannot draw. Deliberately the same mapping the assist endpoint applies to producer output — the
#: normalisation is a property of the vocabulary, not of who is speaking it.
CANONICAL_SHAPE: dict[str, str] = {
    "rectangle": "bbox",
    "rect": "bbox",
    "box": "bbox",
    "bbox": "bbox",
    "polygon": "polygon",
    "mask": "mask",
    "point": "keypoint",
    "keypoint": "keypoint",
    "line": "polyline",
    "polyline": "polyline",
    "baseline": "polyline",
}

#: Columns read off an imported row. A row may carry the whole annotations schema — it is the
#: canonical format, so that is the normal case — and everything outside this set is IGNORED rather
#: than refused: `created_at`, `reviewer` and the identity key fields belong to the table the draft
#: is eventually written into, and are stamped there by the server, never accepted from a caller.
_TEXTUAL = ("label", "text", "group", "model_version", "parent_id")
_NUMERIC = ("x", "y", "width", "height", "rotation", "confidence")
_INTEGER = ("char_start", "char_end", "time_start", "time_end", "mask_height", "mask_width")

#: Label format 1's time columns, float seconds. A table carrying them states its times in a format this import does not
#: read, and taking its rows without them would land timed labels with no time.
_SECONDS = ("t_start", "t_end")

#: The one column an imported row cannot do without. Everything else has a defensible default; a row
#: with no shape type is not an annotation, it is a row.
_REQUIRED = "shape_type"

#: Stamped onto every imported shape. The draft vocabulary has no `status` column — `status` is an
#: ANNOTATIONS-table field, and these rows only acquire one when they are written there — so
#: "this was not drawn here" is carried by `source` plus `Draft.origin`, and the task's own state
#: machine is what guarantees the work is still reviewed. Import cannot skip submit or accept.
IMPORT_SOURCE = "import"


def _cell(row: dict[str, Any], name: str) -> Any:
    value = row.get(name)
    return None if value is None else value


def shapes_from_ipc(
    payload: bytes,
    *,
    max_bytes: int,
    ontology: LabelOntology | None = None,
    taken_ids: set[str] | None = None,
    time_base: TimeBase | None = None,
) -> tuple[list[Shape], list[Link]]:
    """Decode Arrow IPC into draft shapes + links, or raise `ValidationError` naming the offender. A row's time is held to
    ``time_base``, the item's (`annotator.item_time.held_to`): a 422 for another base, or for a time on an item that has
    none.

    Fails CLOSED, as the whole service does on an unreadable ontology: an import is a
    bulk write of somebody else's data that nobody is watching, so a label outside the taxonomy must
    be refused AT THE DOOR and named, not discovered at submit after a reviewer has already worked
    through the item.
    """
    table = _read_table(payload, max_bytes=max_bytes)
    if seconds := [name for name in _SECONDS if name in table.schema.names]:
        raise ValidationError(
            f"import refused — the table carries {seconds}, label format 1's float seconds: a time is time_start and time_end, the item's frame or "
            "sample numbers (docs/PUBLISHED-LABELS.md § Time)"
        )
    taken = set(taken_ids or ())

    shapes: list[Shape] = []
    links: list[Link] = []
    # A string the store cannot hold (a NUL, a lone surrogate), in a cell or in JSON a cell carries, is refused where the
    # draft is written (`annotator.text.storable_json`), on the document the rows become.
    for index, row in enumerate(table.to_pylist()):
        shape = _shape(row, index, taken, time_base)
        taken.add(shape.shape_id)
        shapes.append(shape)
        links.extend(_links(row, shape.shape_id, index))

    # The ontology check runs over the WHOLE set, after normalisation, because that is what the
    # canvas and the submit will see. Checking raw rows would refuse `rectangle` for a class whose
    # declared tool is `bbox` — a rejection caused by the importer's own vocabulary rather than by
    # anything wrong with the data.
    if ontology is not None:
        # Through `ShapeLike`, the same bridge the store's submit check uses: the validator reads
        # id/type/label/attributes, and speaking to it in its own vocabulary is what keeps import and
        # submit judging by one implementation rather than two that agree until they don't.
        lookalikes = [ShapeLike.model_validate(s.model_dump(mode="json")) for s in shapes]
        violation = membership_violation(ontology, lookalikes)
        if violation is not None:
            raise ValidationError(f"import refused — {violation}")

        declared_relations = {r.name for r in ontology.relations}
        for link in links:
            if link.name not in declared_relations:
                raise ValidationError(f"import refused — relation {link.name!r} is not declared; known relations are {sorted(declared_relations)}")

    known = {s.shape_id for s in shapes} | set(taken_ids or ())
    for link in links:
        for end, shape_id in (("from", link.from_shape), ("to", link.to_shape)):
            if shape_id not in known:
                raise ValidationError(f"import refused — relation {link.name!r} points at unknown shape {shape_id!r} ({end})")

    return shapes, links


def _read_table(payload: bytes, *, max_bytes: int) -> pa.Table:
    """Arrow IPC bytes → a table whose buffers and names are validated, with a refusal a human can act on.

    Both framings are accepted because both are what `pyarrow` produces depending on which writer
    the caller reached for, and telling someone their valid Arrow file is invalid because they used
    `new_file` instead of `new_stream` is a distinction the format does not ask them to care about.

    Validated before any row is read, because `to_pylist` follows the body's own offsets: an offset
    past its values buffer becomes a shape's text holding process memory, which the draft stores and
    the route returns. Held to ``max_bytes`` once inflated and to what its bytes carry before any row is
    read, so a body cannot declare rows no byte backs. The rows an honest body does carry are not bounded
    here, and `to_pylist` builds a dict for each.
    """
    if not payload:
        raise ValidationError("import refused — the request carried no data")
    try:
        return decode_arrow_stream_or_file(payload, max_bytes=max_bytes)
    except ArrowBodyError as exc:
        raise ValidationError(f"import refused — the payload is not valid Arrow IPC ({exc})") from exc


def _whole(value: object, name: str) -> int:
    """``value`` as the whole number it is; a fraction or a non-number is refused, never truncated (a time of 12.6 frames
    names no frame)."""
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise ValueError(f"{name} {value!r} is not a whole number")
    if isinstance(value, float) and not value.is_integer():
        raise ValueError(f"{name} {value!r} is not a whole number")
    return int(value)


def _shape(row: dict[str, Any], index: int, taken: set[str], time_base: TimeBase | None) -> Shape:
    raw_type = _cell(row, _REQUIRED)
    if raw_type is None or str(raw_type) == "":
        raise ValidationError(f"import refused — row {index} has no {_REQUIRED}")
    shape_type = CANONICAL_SHAPE.get(str(raw_type).lower(), str(raw_type).lower())

    # The canonical schema's identity column is `id`; the draft's is `shape_id`. Accept either, and
    # mint one when neither is present — an import with no ids is perfectly reasonable, it just
    # cannot carry links.
    supplied = _cell(row, "shape_id") or _cell(row, "id")
    shape_id = str(supplied) if supplied else None
    if shape_id is not None and len(shape_id) > MAX_ID:
        raise ValidationError(f"import refused — row {index} has a shape id longer than {MAX_ID} characters")
    if shape_id is not None and shape_id in taken:
        # Re-keying silently would re-point any link that named it at a DIFFERENT annotation, which
        # is a wrong answer rather than a failed import. Refuse and name it.
        raise ValidationError(f"import refused — row {index} reuses shape id {shape_id!r}, which is already in this draft")

    fields: dict[str, Any] = {"shape_type": shape_type, "source": IMPORT_SOURCE}
    if shape_id is not None:
        fields["shape_id"] = shape_id
    for name in _TEXTUAL:
        value = _cell(row, name)
        if value is not None:
            fields[name] = str(value)
    try:
        for name in _NUMERIC:
            value = _cell(row, name)
            if value is not None:
                fields[name] = float(value)
        for name in _INTEGER:
            value = _cell(row, name)
            if value is not None:
                fields[name] = _whole(value, name)
        polygon = _cell(row, "polygon")
        if polygon is not None:
            fields["polygon"] = [float(v) for v in polygon]
        num, den = _cell(row, "time_base_num"), _cell(row, "time_base_den")
        stated = (
            None
            if num is None and den is None
            else time_base_of(None if num is None else _whole(num, "time_base_num"), None if den is None else _whole(den, "time_base_den"))
        )
    except (TypeError, ValueError) as exc:
        raise ValidationError(f"import refused — row {index} holds a number that is not one ({exc})") from exc
    # The row's time is the item's frames or samples, in the base its dataset declares (`annotator.item_time`).
    if fields.get("time_start") is not None or fields.get("time_end") is not None:
        fields["time_base"] = held_to(stated, time_base, what=f"import row {index}")
    elif stated is not None:
        raise ValidationError(f"import refused — row {index} states a time base and no time")
    difficult = _cell(row, "difficult")
    if difficult is not None:
        fields["difficult"] = bool(difficult)
    fields["attributes"] = _attributes(row, index)
    if (mask := _mask(_cell(row, "mask"), index)) is not None:
        fields["mask"] = mask
    try:
        check_mask_fields(fields.get("mask"), fields.get("mask_height"), fields.get("mask_width"))
    except ValueError as exc:
        raise ValidationError(f"import refused — row {index}'s mask is not one label format 4 holds ({exc})") from exc

    try:
        return Shape.model_validate(fields)
    except pydantic.ValidationError as exc:  # its message names the field
        raise ValidationError(f"import refused — row {index} is not a valid annotation ({exc})") from exc


def _mask(value: object, index: int) -> str | None:
    """A row's mask as the draft holds it, COCO's compressed counts as text: a string column's as it is, a binary
    column's bytes read as the ASCII they are; none for an empty or null cell.

    Raises:
        ValidationError: The cell is past `MAX_MASK`, bytes that are not ASCII, or a PNG `data:` URL (label format 3's
            mask), each named.
    """
    if value is None or value in {"", b""}:
        return None
    if isinstance(value, bytes):
        try:
            value = value.decode("ascii")
        except UnicodeDecodeError as exc:
            raise ValidationError(f"import refused — row {index}'s mask is bytes that are not COCO's compressed counts, which are ASCII") from exc
    text = str(value)
    if len(text) > MAX_MASK:
        raise ValidationError(f"import refused — row {index}'s mask is longer than {MAX_MASK} characters")
    if text.startswith("data:"):
        raise ValidationError(
            f"import refused — row {index}'s mask is a PNG picture, label format 3's mask: label format 4 holds a mask as COCO run lengths "
            "(mask, mask_height, mask_width; docs/PUBLISHED-LABELS.md § Masks)"
        )
    return text


def _attributes(row: dict[str, Any], index: int) -> dict[str, str]:
    """`attributes` as the ontology means it: a flat string map.

    Values are stringified rather than refused when they arrive as numbers or booleans, because the
    ontology's own attribute types (`int`, `bool`, `enum`) are declared over string values and
    validated by parsing them — so an integer attribute written as an Arrow int is the SAME value,
    spelled the way its writer happened to spell it.
    """
    raw = _cell(row, "attributes")
    if raw is None:
        return {}
    if isinstance(raw, str):
        try:
            raw = embedded_json(raw, max_chars=MAX_METADATA) if raw else {}
        except ValueError as exc:
            raise ValidationError(f"import refused — row {index}'s attributes cell {exc}") from exc
    if not isinstance(raw, dict):
        raise ValidationError(f"import refused — row {index} has attributes that are not an object")
    return {str(k): ("" if v is None else str(v)) for k, v in raw.items()}


def _links(row: dict[str, Any], shape_id: str, index: int) -> list[Link]:
    """The row's `links` column → typed edges.

    `from_shape` defaults to the row that carries the link, which is what makes the column usable at
    all: a per-row JSON array most naturally reads as "this annotation's edges", and demanding the
    writer repeat the row's own id would be ceremony. A link that DOES name its source is honoured
    as written, so a file that carries full triples round-trips unchanged.
    """
    raw = _cell(row, "links")
    if raw is None or raw == "":
        return []
    if isinstance(raw, str):
        try:
            raw = embedded_json(raw, max_chars=None)
        except ValueError as exc:
            raise ValidationError(f"import refused — row {index}'s links cell {exc}") from exc
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ValidationError(f"import refused — row {index} has links that are not an array")

    out: list[Link] = []
    for entry in raw:
        if not isinstance(entry, dict):
            raise ValidationError(f"import refused — row {index} has a link that is not an object")
        name, to_shape = entry.get("name"), entry.get("to_shape")
        if not name or not to_shape:
            raise ValidationError(f"import refused — row {index} has a link without a name and a to_shape")
        link = {"name": str(name), "from_shape": str(entry.get("from_shape") or shape_id), "to_shape": str(to_shape)}
        if len(link["name"]) > MAX_NAME:
            raise ValidationError(f"import refused — row {index} has a link name longer than {MAX_NAME} characters")
        if any(len(link[end]) > MAX_ID for end in ("from_shape", "to_shape")):
            raise ValidationError(f"import refused — row {index} has a link end longer than {MAX_ID} characters")
        try:
            out.append(Link.model_validate(link))
        except pydantic.ValidationError as exc:
            raise ValidationError(f"import refused — row {index} has a link that is not valid ({exc})") from exc
    return out
