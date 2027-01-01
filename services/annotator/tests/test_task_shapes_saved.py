"""What each labeling task's SAVED work actually looks like — proven on the real save door.

The e2e suites stub the save POST, so a field the client sends and the server silently drops is invisible to them: the
canvas shows the annotation, the payload asserts clean, and the draft holds it without the field. These tests drive the
canvas's save door over HTTP (`work_client`) and read the rows back as the canvas does, per task shape:

* a model PREDICTION (status/source/scores — the review queue's input),
* the composite OCR/HTR item (region classes + per-region transcription + a span + a page tag in ONE save — the
  layout-plus-content task every template composes toward),
* per-row attributes, through an insert and an edit,
* a box a person makes a polygon, its undo, and what is published of it.

Every field the frontend's ``InsertRow`` sends must be DECLARED on ``NewAnnotation``: pydantic ignores unknown fields by
default, so an undeclared field is not an error anywhere, it is a value that quietly never lands.
"""

from __future__ import annotations

import json
from datetime import UTC, datetime
from typing import Any, cast

import numpy as np
import pyarrow as pa
import pycocotools.mask as coco
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from annotator.api.security import current_subject
from annotator.state.store import AnnotatorStore
from annotator.text import MAX_JSON_DEPTH, MAX_MASK
from tests.annotator_state import stored_work
from tests.model_item import issue
from tests.published import planned


UNIT = f"/api/annotations/{'a' * 16}/0/19"
QUERY = {"project": "p1", "task": "t1", "dataset": "scans~acme$proj1"}


def _saved(client: TestClient, base: int = 0, **body: Any) -> dict[str, dict[str, Any]]:
    """Save ``body`` on task t1's unit and answer the rows the canvas reads back, by id."""
    response = client.post(UNIT, params=QUERY, json={"base_version": base, **body})
    assert response.status_code == 200, response.text
    read = client.get(UNIT, params=QUERY)
    return {row["id"]: row for row in pa.ipc.open_stream(read.content).read_all().to_pylist()}


def test_a_prediction_saves_the_scores_the_review_queue_ranks_by(work_client: TestClient) -> None:
    prediction = {
        "id": "p1",
        "shape_type": "bbox",
        "x": 5,
        "y": 5,
        "width": 50,
        "height": 20,
        "label": "stamp",
        "status": "prediction",
        "source": "model:grounding-dino",
        "model_version": "2026.11",
        "confidence": 0.7,
        "uncertainty": 0.45,
    }

    issue(work_client, "t1", prediction)
    r = _saved(work_client, inserts=[prediction])["p1"]

    assert (r["status"], r["source"], r["model_version"]) == ("prediction", "model:grounding-dino", "2026.11")
    assert r["confidence"] == pytest.approx(0.7) and r["uncertainty"] == pytest.approx(0.45)


_PROPOSAL = {"id": "p1", "shape_type": "bbox", "status": "prediction", "source": "model:detector", "model_version": "v1", "confidence": 0.7}


@pytest.mark.parametrize(
    ("save", "status", "said"),
    [
        pytest.param({"inserts": [{**_PROPOSAL, "model_version": None}]}, 422, "a model's row names the model's version and its score", id="no-version"),
        pytest.param({"inserts": [{**_PROPOSAL, "confidence": None}]}, 422, "a model's row names the model's version and its score", id="no-score"),
        pytest.param(
            {"inserts": [{**_PROPOSAL, "status": "predicted"}]},
            422,
            "Input should be 'accepted', 'reviewed', 'rejected' or 'prediction'",
            id="another-spelling",
        ),
        pytest.param({"inserts": [{**_PROPOSAL, "source": "human"}]}, 422, "a proposal names the model that made it", id="no-model"),
        pytest.param({"inserts": [{**_PROPOSAL, "status": "accepted", "source": "human"}]}, 422, "only a model's row names a model version", id="a-persons"),
        pytest.param({"edits": [{"id": "par", "status": "prediction"}]}, 400, "only a model's shape is a proposal", id="a-persons-made-a-proposal"),
    ],
)
def test_a_save_is_refused_when_a_proposal_does_not_say_what_made_it_or_a_persons_shape_claims_to_be_one(
    work_client: TestClient, save: dict[str, Any], status: int, said: str
) -> None:
    _saved(work_client, inserts=[{"id": "par", "shape_type": "bbox", "label": "paragraph"}])

    refused = work_client.post(UNIT, params=QUERY, json={"base_version": 1, **save})

    assert refused.status_code == status, refused.text
    assert said in refused.text


def test_the_composite_ocr_item_saves_as_one_coherent_revision(work_client: TestClient) -> None:
    """The layout-plus-content task: region classes, a transcription ON a region, a span INTO that transcription, and
    an item-level tag — one save, one revision, every relationship intact."""
    paragraph = {
        "id": "par",
        "shape_type": "polygon",
        "polygon": [10.0, 50.0, 210.0, 50.0, 210.0, 150.0, 10.0, 150.0],
        "label": "paragraph",
        "text": "för att samla allmogen mot unionskungen",
    }
    by_id = _saved(
        work_client,
        inserts=[
            {"id": "hdr", "shape_type": "bbox", "x": 10, "y": 5, "width": 200, "height": 30, "label": "header"},
            paragraph,
            {"id": "ent", "shape_type": "text", "label": "person", "parent_id": "par", "char_start": 27, "char_end": 39},
            {"id": "pg", "shape_type": "tag", "label": "damaged", "source": "bulk"},
        ],
    )

    assert sorted(by_id) == ["ent", "hdr", "par", "pg"]
    assert (by_id["hdr"]["label"], by_id["hdr"]["shape_type"]) == ("header", "bbox")
    # The transcription lives ON the region row — layout and content are one row, not two planes.
    assert (by_id["par"]["label"], by_id["par"]["text"]) == ("paragraph", "för att samla allmogen mot unionskungen")
    # The entity span anchors INTO the region's transcription by id + offsets; a row that is no span says -1.
    assert by_id["ent"]["parent_id"] == "par"
    assert by_id["par"]["text"][by_id["ent"]["char_start"] : by_id["ent"]["char_end"]] == "unionskungen"
    assert (by_id["hdr"]["char_start"], by_id["hdr"]["char_end"]) == (-1, -1)
    # A label suggested at send, which a person took: their own row, naming where it came from.
    assert (by_id["pg"]["shape_type"], by_id["pg"]["source"], by_id["pg"]["reviewer"]) == ("tag", "bulk", "anon")
    # Every row carries the SAME unit identity — the item stays one queryable thing.
    assert {(r["doc_id"], r["speech_id"], r["chunk_id"]) for r in by_id.values()} == {("a" * 16, 0, 19)}


def test_per_row_attributes_ride_metadata_through_an_insert_and_an_edit_stamped_by_the_server(work_client: TestClient) -> None:
    """The ontology's typed per-class attributes (`reading order`, `script`, …) are a JSON object of string values in
    `metadata`, the same flat map the submit validator parses, through the insert and the inspector's field edit alike.
    Who wrote the row is the verified caller, whatever the edit claims."""
    _saved(work_client, inserts=[{"id": "par", "shape_type": "polygon", "label": "paragraph", "metadata": '{"order": "2", "script": "cursive"}'}])

    after = _saved(work_client, 1, edits=[{"id": "par", "metadata": '{"order": 1, "script": "cursive"}', "reviewer": "mallory"}])["par"]

    assert json.loads(after["metadata"]) == {"order": "1", "script": "cursive"}
    assert (after["label"], after["reviewer"]) == ("paragraph", "anon")


#: The outline a person made of a box: its four corners, one of them pulled in, and the box around them.
_OUTLINE = {"x": 8.0, "y": 16.0, "width": 36.0, "height": 28.0, "polygon": [12.0, 16.0, 40.0, 24.0, 44.0, 44.0, 8.0, 36.0]}


def test_a_box_a_person_makes_a_polygon_is_saved_as_one_and_undone_after_the_save_is_the_box_it_was(work_client: TestClient) -> None:
    """The canvas's "Convert to polygon" sends the row's new shape beside its outline, and its undo sends both as they were.
    The box's turn stays on the row the whole time, so the box that comes back is turned as it was."""
    box = _saved(
        work_client, inserts=[{"id": "b", "shape_type": "bbox", "x": 10.0, "y": 20.0, "width": 40.0, "height": 20.0, "rotation": 0.5, "label": "seal"}]
    )["b"]
    stamped = {"updated_at"}

    polygon = _saved(work_client, 1, edits=[{"id": "b", "shape_type": "polygon"}], geometry=[{"id": "b", **_OUTLINE}])["b"]
    undone = _saved(work_client, 2, edits=[{"id": "b", "shape_type": "bbox"}], geometry=[{k: box[k] for k in ("id", *_OUTLINE)}])["b"]

    assert {k: v for k, v in polygon.items() if k not in stamped} == {
        k: v for k, v in (box | {"shape_type": "polygon", **_OUTLINE}).items() if k not in stamped
    }
    assert {k: v for k, v in undone.items() if k not in stamped} == {k: v for k, v in box.items() if k not in stamped}


#: A model's box that came with an outline: made a polygon, its kind is all that a person changes of it.
_MODELS_BOX = {**_PROPOSAL, **_OUTLINE}


@pytest.mark.parametrize(
    "saves",
    [
        pytest.param([{"inserts": [_MODELS_BOX]}, {"edits": [{"id": "p1", "shape_type": "polygon", "status": "accepted"}]}], id="after-it-was-saved"),
        pytest.param([{"inserts": [{**_MODELS_BOX, "shape_type": "polygon", "status": "accepted"}]}], id="as-it-is-saved"),
    ],
)
def test_a_models_box_a_person_makes_a_polygon_is_their_change_of_it_and_is_published_as_a_polygon(
    work_client: TestClient, saves: list[dict[str, Any]]
) -> None:
    """The row still names the model that drew the box, at its version and score, and carries the mark of a proposal a
    person changed, whichever save brings the polygon: one of the box saved before, or the first."""
    app, portal = cast("FastAPI", work_client.app), work_client.portal
    assert portal is not None, "the client is not running the app"
    store: AnnotatorStore = app.state.store
    issue(work_client, "t1", _MODELS_BOX)
    for base, save in enumerate(saves):
        _saved(work_client, base, **save)
    for who, event in (("anon", "submit"), ("rita", "accept")):
        app.dependency_overrides[current_subject] = lambda who=who: who
        fired = work_client.post("/tasks/t1/events", params={"project": "p1"}, json={"event": event})
        assert fired.status_code == 200, (event, fired.text)

    project = portal.call(store.get_project, "p1")
    assert project is not None
    items = [item.read() for item in portal.call(lambda: store.publish_part("p1", "", inclusive=True, budget=1 << 20))]
    (row,) = planned(project, items, publish_id="pub", published_at=datetime.now(UTC)).rows

    (shape,) = stored_work(work_client, "t1")["shapes"]
    assert (shape["shape_type"], shape["edited"]) == ("polygon", True)
    assert {k: row[k] for k in ("shape_type", *_OUTLINE, "model_id", "model_version", "confidence", "accepted_by", "accepted_kind")} == {
        "shape_type": "polygon",
        **_OUTLINE,
        "model_id": "detector",
        "model_version": "v1",
        "confidence": 0.7,
        "accepted_by": "anon",
        "accepted_kind": "person",
    }


def _page_mask() -> tuple[str, int, int]:
    """A 4096 x 4096 page brushed with one large region and 400 square blobs, added and erased, as run lengths: 78,877 bytes."""
    rows, cols = np.ogrid[0:4096, 0:4096]
    page = ((rows - 2050) / 1750) ** 2 + ((cols - 2000) / 1600) ** 2 < 1
    rng = np.random.default_rng(4096)
    for y, x, r, ink in zip(rng.uniform(0, 4096, 400), rng.uniform(0, 4096, 400), rng.uniform(10, 80, 400), rng.random(400) < 0.5, strict=True):
        page[max(0, int(y - r)) : int(y + r), max(0, int(x - r)) : int(x + r)] = ink
    return coco.encode(np.asfortranarray(page.astype(np.uint8)))["counts"].decode(), 4096, 4096


@pytest.mark.parametrize(
    ("mask", "status", "refused"),
    [
        pytest.param(_page_mask(), 200, None, id="a-whole-page-brushed-mask"),
        pytest.param(("0" * (MAX_MASK + 1), 4096, 4096), 422, ("body.inserts.0.mask", "at most"), id="past-the-bound"),
        pytest.param(("1", 2, 3), 422, ("body.inserts.0", "a 2 x 3 mask has 6"), id="counts-covering-other-pixels-than-its-size"),
        pytest.param(("data:image/png;base64,iVBORw0KGgo=", 2, 3), 422, ("body.inserts.0", "not one of them"), id="a-png-picture"),
    ],
)
def test_a_mask_is_kept_up_to_its_bound_and_one_the_label_format_does_not_hold_is_refused_naming_it(
    work_client: TestClient, mask: tuple[str, int, int], status: int, refused: tuple[str, str] | None
) -> None:
    """A mask is its run lengths in COCO's compressed string beside its height and width; a 4096 x 4096 page with a brushed
    region measures 78,877 bytes. One past `MAX_MASK` (half a draft's 8 MiB) is refused before its content is read, and
    counts that do not cover the size the row states, or a label format 3 PNG `data:` URL, are refused, the field named."""
    counts, height, width = mask

    r = work_client.post(
        UNIT,
        params=QUERY,
        json={"base_version": 0, "inserts": [{"id": "m1", "shape_type": "mask", "mask": counts, "mask_height": height, "mask_width": width}]},
    )

    assert r.status_code == status, r.text[:300]
    if refused is not None:
        errors = r.json()["errors"]
        assert [e["field"] for e in errors] == [refused[0]]
        assert refused[1] in errors[0]["message"], errors


_BOX = {"shape_type": "bbox", "x": 1.0, "y": 1.0, "width": 2.0, "height": 2.0}


@pytest.mark.parametrize(
    ("save", "status", "said"),
    [
        pytest.param({"edits": [{"id": "k", "shape_type": "polygon"}]}, 400, "annotation k is a keypoint", id="a-point-made-a-polygon"),
        pytest.param(
            {"edits": [{"id": "b", "shape_type": "polygon"}], "geometry": [{"id": "b", "x": 1, "y": 1, "width": 2, "height": 2, "polygon": [1, 1, 3, 3]}]},
            400,
            "annotation b needs at least three points to be a polygon, and has 2",
            id="a-polygon-of-two-points",
        ),
        pytest.param({"edits": [{"id": "b", "shape_type": "mask"}]}, 422, "Input should be 'bbox' or 'polygon'", id="a-box-made-a-mask"),
        pytest.param({"inserts": [_MODELS_BOX]}, 422, "which the workbench did not ask for it on this item", id="a-models-polygon-brought-as-a-box"),
    ],
)
def test_a_save_that_makes_a_shape_what_it_cannot_be_is_refused_and_changes_nothing(
    work_client: TestClient, save: dict[str, Any], status: int, said: str
) -> None:
    _saved(work_client, inserts=[{"id": "k", "shape_type": "keypoint", "polygon": [5, 5]}, {**_BOX, "id": "b"}])
    issue(work_client, "t1", {**_MODELS_BOX, "shape_type": "polygon"})
    before = stored_work(work_client, "t1")

    refused = work_client.post(UNIT, params=QUERY, json={"base_version": 1, **save})

    assert (refused.status_code, said in refused.text) == (status, True), refused.text
    assert stored_work(work_client, "t1") == before


UNSTORABLE = (422, "the task's work cannot be kept: ")


def _nested(levels: int) -> str:
    """An attributes object whose one value nests ``levels - 1`` arrays: ``levels`` deep in all."""
    return '{"k":' + "[" * (levels - 1) + "]" * (levels - 1) + "}"


@pytest.mark.parametrize(
    ("change", "answer"),
    [
        pytest.param({"inserts": [{**_BOX, "id": "m1", "metadata": json.dumps({"\x00": "v"})}]}, UNSTORABLE, id="insert-a-nul-in-a-key"),
        pytest.param({"edits": [{"id": "m0", "metadata": json.dumps({"k": "\x00"})}]}, UNSTORABLE, id="edit-a-nul-in-a-value"),
        pytest.param({"edits": [{"id": "m0", "metadata": json.dumps({"k": "\ud800"})}]}, UNSTORABLE, id="edit-a-lone-surrogate-in-a-value"),
        pytest.param({"edits": [{"id": "m0", "metadata": json.dumps({"k": "\\\x00"})}]}, UNSTORABLE, id="a-backslash-then-a-nul"),
        pytest.param(
            {"inserts": [{**_BOX, "id": "m1", "metadata": _nested(10_000)}]},
            (400, f"metadata nests deeper than {MAX_JSON_DEPTH} levels"),
            id="insert-json-ten-thousand-deep",
        ),
        pytest.param(
            {"edits": [{"id": "m0", "metadata": _nested(MAX_JSON_DEPTH + 1)}]},
            (400, f"metadata nests deeper than {MAX_JSON_DEPTH} levels"),
            id="one-level-past-the-depth-bound",
        ),
        pytest.param(
            {"edits": [{"id": "m0", "metadata": '{"k":' + "9" * 5000 + "}"}]},
            (400, "metadata is not valid JSON (Exceeds the limit (4300 digits)"),
            id="a-number-past-the-digit-limit",
        ),
        pytest.param(
            {"edits": [{"id": "m0", "metadata": _nested(MAX_JSON_DEPTH)}]},
            {"k": "[" * (MAX_JSON_DEPTH - 1) + "]" * (MAX_JSON_DEPTH - 1)},
            id="at-the-depth-bound",
        ),
        pytest.param({"edits": [{"id": "m0", "metadata": json.dumps({"k": "\\u0000"})}]}, {"k": "\\u0000"}, id="a-backslash-then-the-text-u0000"),
        pytest.param({"edits": [{"id": "m0", "metadata": json.dumps({"k": "\\\\u0000"})}]}, {"k": "\\\\u0000"}, id="two-backslashes-then-the-text"),
        pytest.param({"edits": [{"id": "m0", "metadata": json.dumps({"skrift": "kursiv å 😀"})}]}, {"skrift": "kursiv å 😀"}, id="non-ascii-text"),
    ],
)
def test_a_save_the_store_cannot_hold_is_refused_whole_and_any_other_is_kept(
    work_client: TestClient, change: dict[str, Any], answer: tuple[int, str] | dict[str, str]
) -> None:
    """Attributes ride the save as JSON text the door decodes. That text is decoded to a bounded depth (deeper is the
    door's 400, never the interpreter's recursion limit), and the store's write boundary holds the rest: a NUL or a lone
    surrogate anywhere in the document, a key included, is a 422 naming the task's work. A refused save leaves the draft as
    it was. A backslash followed by the text `u0000` is text, and is kept, as non-ASCII text is."""
    _saved(work_client, inserts=[{**_BOX, "id": "m0", "metadata": '{"k": "v"}'}])

    r = work_client.post(UNIT, params=QUERY, json={"base_version": 1, **change})

    rows = {row["id"]: row for row in pa.ipc.open_stream(work_client.get(UNIT, params=QUERY).content).read_all().to_pylist()}
    if isinstance(answer, tuple):
        status, detail = answer
        assert (r.status_code, r.json()["detail"].startswith(detail)) == (status, True), r.text[:300]
        assert (sorted(rows), json.loads(rows["m0"]["metadata"])) == (["m0"], {"k": "v"})
    else:
        assert r.status_code == 200, r.text[:300]
        assert json.loads(rows["m0"]["metadata"]) == answer
