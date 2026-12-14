"""The Label grid's text edit, at the annotator's own doors: an open item's work is read, the item claimed, and its own text
written on the revision that read answered; a change landing between that read and the save refuses it; and the listing
the grid reads says what the item's text now reads.

The annotator's real doors over HTTP on a real PostgreSQL, reading a real Lance dataset.
"""

from __future__ import annotations

from fastapi.testclient import TestClient

from tests.annotator_state import stored_work
from tests.model_item import DATASET, Build


MORE_DOCS = ("b" * 16,)
#: t2's unit and its annotations door, as the grid names them.
DOOR = f"/api/annotations/{MORE_DOCS[0]}/0/19"
WORK = {"project": "p1", "task": "t2", "dataset": DATASET}
TEXT = {"id": "own", "shape_type": "text", "text": "Soundings at the mouth.", "source": "dataset"}


def _revision(client: TestClient) -> int:
    read = client.get(DOOR, params=WORK)
    assert read.status_code == 200, read.text
    return int(read.headers["x-annotations-version"])


def test_a_claim_leaves_the_revision_so_a_text_saved_on_it_lands_and_a_change_since_refuses_the_next(client_for: Build) -> None:
    client = client_for(None, more_docs=MORE_DOCS)
    opened = _revision(client)
    assert client.post("/tasks/t2/events", json={"event": "claim"}).status_code == 200

    saved = client.post(DOOR, params=WORK, json={"base_version": opened, "inserts": [TEXT]})
    # Someone else's change lands on top; a correction still built on the revision it was read at is refused.
    moved = client.post(DOOR, params=WORK, json={"base_version": saved.json()["version"], "edits": [{"id": "own", "text": "Soundings."}]})
    stale = client.post(DOOR, params=WORK, json={"base_version": saved.json()["version"], "edits": [{"id": "own", "text": "Mouth."}]})

    assert (opened, saved.status_code, saved.json()) == (0, 200, {"saved": 1, "version": 1, "automatic": None, "automatic_refused": None})
    assert (moved.status_code, stale.status_code) == (200, 409)
    assert stale.json()["current_version"] == moved.json()["version"], "the refusal does not say where the work stands"
    assert [s["text"] for s in stored_work(client, "t2")["shapes"]] == ["Soundings."]
    # What the grid's listing says the item's text now reads: the work's, not the dataset row's.
    listed = client.get("/projects/p1/tasks", params={"open_to": "anon", "include": ["details", "work"]}).json()["details"]
    assert {d["task_id"]: d["work"]["text"] for d in listed} == {"t1": None, "t2": "Soundings."}
