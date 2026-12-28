"""Find similar lists the project's items most like one, from that item's own stored vector, as the grid lists items.

The annotator's real doors over HTTP on a real PostgreSQL, reading a real Lance dataset whose embeddings are two numbers
a row (`VECTORS`), so every neighbour's place is worked out by hand. Its units are named by a string doc key and two
integer key fields (`<doc>/0/19`), one doc key zero-padded, each spelled as its item was sent.
"""

from __future__ import annotations

from typing import cast

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from annotator.projects.models import Shape
from annotator.state.store import AnnotatorStore
from tests.model_item import DATASET, DOC, EMBEDDER, Build
from tests.stalled_storage import stalled


#: The documents of tasks t2 to t5, beside t1's (`DOC`).
MORE_DOCS = ("b" * 16, "c" * 16, "d" * 16, "0" * 15 + "5")
#: From t1's (1, 0): t2 at 0.005, t5 at 0.293, t3 at 1 and t4 at 2.
VECTORS = {DOC: [1.0, 0.0], MORE_DOCS[0]: [1.0, 0.1], MORE_DOCS[1]: [0.0, 1.0], MORE_DOCS[2]: [-1.0, 0.0], MORE_DOCS[3]: [0.7, 0.7]}
#: What the Label grid asks of a labeler's pass: the items open to them, with their work.
GRID = {"open_to": "anon", "include": ["details", "work"]}


def _submit(client: TestClient, task_id: str) -> None:
    """``task_id`` claimed by the local person, tagged and submitted: in review, no longer open to their labeling."""
    assert client.portal is not None
    store: AnnotatorStore = cast("FastAPI", client.app).state.store
    assert client.post(f"/tasks/{task_id}/events", json={"event": "claim"}).status_code == 200
    tag = Shape(shape_id=f"s-{task_id}", shape_type="tag", label="seal")
    client.portal.call(lambda: store.change_draft(task_id, author="anon", change=lambda _draft, _now: ([tag], []), base_revision=0))
    assert client.post(f"/tasks/{task_id}/events", json={"event": "submit"}).status_code == 200


@pytest.mark.parametrize(
    ("searchable", "apart"),
    [
        pytest.param(True, False, id="search-binding"),
        pytest.param(False, False, id="sampling-embeddings"),
        # The vectors' table names its rows by the key fields alone: the doc key is read beside them from the row table.
        pytest.param(False, True, id="vectors-without-the-doc-key"),
    ],
)
def test_the_items_like_one_are_the_projects_items_open_to_the_person_nearest_first(client_for: Build, searchable: bool, apart: bool) -> None:
    client = client_for(None, tools_of={"seal": ["tag"]}, more_docs=MORE_DOCS, vectors=VECTORS, searchable=searchable, vectors_apart=apart)
    # t2, the nearest, is in review: no longer the person's to label. t3 is no longer an item of the project, its row
    # still in the dataset.
    _submit(client, "t2")
    assert client.delete("/projects/p1/tasks/t3").status_code == 200

    similar = client.get("/projects/p1/tasks/t1/similar", params=GRID)

    assert similar.status_code == 200, similar.text
    body = similar.json()
    assert [d["task_id"] for d in body["details"]] == ["t5", "t4"]
    assert [d["work"]["revision"] for d in body["details"]] == [0, 0]
    vectors = "vectors.embedding" if apart else "chunks.embedding"
    assert (body["matched"], body["similar"]) == (2, {"task_id": "t1", "vectors": vectors, "model": EMBEDDER, "compared": 4, "reason": ""})


@pytest.mark.parametrize(
    ("vectors", "said"),
    [
        pytest.param(
            None,
            {
                "vectors": None,
                "reason": f"{DATASET} declares no embeddings (no vector binding of its search, no sampling.embeddings), so no item of it can be found like another",
            },
            id="none-declared",
        ),
        pytest.param(
            VECTORS | {DOC: [0.0, 0.0]},
            {"vectors": None, "reason": f"item {DOC}/0/19 of {DATASET} holds a vector of zeros in chunks.embedding, which has no direction to compare by"},
            id="an-items-of-zeros",
        ),
    ],
)
def test_where_nothing_can_be_compared_no_item_is_listed_and_the_answer_says_why(
    client_for: Build, vectors: dict[str, list[float]] | None, said: dict[str, str | None]
) -> None:
    client = client_for(None, more_docs=MORE_DOCS, vectors=vectors)

    similar = client.get("/projects/p1/tasks/t1/similar", params=GRID)

    assert similar.status_code == 200, similar.text
    body = similar.json()
    assert (body["details"], body["matched"]) == ([], 0)
    assert body["similar"] == {"task_id": "t1", "model": None, "compared": 0, **said}


def test_items_like_one_in_storage_that_stopped_answering_are_given_up_in_time(client_for: Build, monkeypatch: pytest.MonkeyPatch) -> None:
    client = client_for(None, more_docs=MORE_DOCS, vectors=VECTORS)

    with stalled(monkeypatch):
        late = client.get("/projects/p1/tasks/t1/similar", params=GRID)

    told = "finding similar items took longer than 0.2 s and was given up; its storage may be slow to answer: try again"
    assert (late.status_code, late.json()["detail"]) == (503, told)
