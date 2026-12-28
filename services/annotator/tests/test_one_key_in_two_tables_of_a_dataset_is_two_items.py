"""One key in two tables of a dataset is two rows, and a project holds an item of each: sent, found alike, measured,
proposed and opened as the row of its own table.

The annotator's real doors over HTTP on a real PostgreSQL, reading a real Lance dataset of letters and their replies,
numbered alike. The letters' numbers are integers and the replies' are text, as two pipelines write them, and each
table's embeddings are two numbers a row, so every neighbour's place is worked out by hand.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from tests.media_catalog import write_table
from tests.model_item import SOURCE, Build


LETTERS = f"{SOURCE}~acme$letters"
SCORER = "scorer"
#: Among the replies, 3 is by 1 and 2 is far; among the letters it is the other way round.
VECTORS = {"letters": [[1.0, 0.0], [1.0, 0.1], [0.0, 1.0]], "replies": [[1.0, 0.0], [0.0, 1.0], [1.0, 0.1]]}


def _table(name: str, numbers: pa.Array, **more: pa.Array) -> pa.Table:
    return pa.table({"n": numbers, "embedding": pa.array(VECTORS[name], pa.list_(pa.float32(), 2)), **more})


def _item(table: str | None, n: int, prefix: str = "") -> dict[str, Any]:
    source = {"kind": "chunks", "keys": [str(n)], "where": LETTERS, "table": table}
    return {"task_id": f"{prefix}{table or 'unnamed'}-{n}", "source": source, "media": {"kind": "image"}}


@pytest.fixture
def client(client_for: Build, tmp_path: Path) -> TestClient:
    """The project `p1`, holding the three letters and the three replies."""
    client = client_for(None, tools_of={"seal": ["tag"]})
    searches = [
        {"name": name, "row_table": name, "vectors": {"text": {"table": name, "column": "embedding", "dim": 2, "query_encoder": "text"}}} for name in VECTORS
    ]
    scores = {"table": "letters", "column": "score", "model": SCORER}
    described = {"identity": {"key_fields": ["n"]}, "searches": searches, "sampling": {"scores": scores}}
    letters = _table("letters", pa.array([1, 2, 3]), score=pa.array([0.9, 0.8, 0.7], pa.float32()))
    write_table(tmp_path, ["acme", "letters", "letters"], letters, descriptor=described)
    write_table(tmp_path, ["acme", "letters", "replies"], _table("replies", pa.array(["1", "2", "3"])))
    assert client.patch("/projects/p1", json={"sampling": "mix", "sampling_model": SCORER}).status_code == 200
    return client


def test_a_row_of_each_table_is_an_item_of_its_own_wherever_an_item_is_named(client: TestClient) -> None:
    rows = [(table, n) for table in ("letters", "replies") for n in (1, 2, 3)]
    receipts = [
        # The default search's table is the one meant where an item names none: its rows are there already.
        client.post("/projects/p1/items", json={"items": items}).json()
        for items in ([_item(*row) for row in rows], [_item(None, 1), _item("letters", 2, "again-"), _item("replies", 2, "again-")])
    ]
    for task_id in ("letters-1", "replies-1"):
        assert client.post(f"/tasks/{task_id}/events", json={"event": "claim"}).status_code == 200
        # The key is read by the type its own table gives it.
        tagged = client.post(
            "/api/annotations/1",
            params={"project": "p1", "task": task_id, "dataset": LETTERS},
            json={"base_version": 0, "inserts": [{"id": f"tag-{task_id}", "shape_type": "tag", "label": "seal"}]},
        )
        assert tagged.status_code == 200, tagged.text
        assert client.post(f"/tasks/{task_id}/events", json={"event": "submit"}).status_code == 200

    alike = {
        task_id: [d["task_id"] for d in client.get(f"/projects/p1/tasks/{task_id}/similar", params={"include": "details"}).json()["details"]]
        for task_id in ("letters-1", "replies-1")
    }
    read = client.post("/projects/p1/sampling/reads", json={"task_ids": [f"{table}-{n}" for table, n in rows]}).json()
    asked = {"dataset": LETTERS, "table": "replies", "keys": ["2", "3"], "count": 1}
    proposal = client.post("/projects/p1/sampling/proposals", json=asked).json()
    for task_id in ("letters-2", "replies-2"):
        assert client.delete(f"/projects/p1/tasks/{task_id}").status_code == 200
    anew = [_item("letters", 2, "chosen-"), _item("replies", 2, "chosen-")]
    assert client.post("/projects/p1/items", json={"items": anew, "proposal": proposal["proposal_id"]}).status_code == 201
    chosen = {item["task_id"]: client.get(f"/tasks/{item['task_id']}").json()["chosen"]["by"] for item in anew}

    assert [(r["created"], r["already"]) for r in receipts] == [(6, 0), (0, 3)]
    assert alike == {"letters-1": ["letters-2", "letters-3"], "replies-1": ["replies-3", "replies-2"]}
    # Each against the labelled item of its own table alone, and only the letters have a score.
    far, near = pytest.approx(1.0), pytest.approx(1 - 1 / 1.01**0.5)
    assert {m["task_id"]: (m["novelty"], m["against"], m["vectors"]) for m in read["measured"]} == {
        "letters-2": (near, 1, "letters.embedding"),
        "letters-3": (far, 1, "letters.embedding"),
        "replies-2": (far, 1, "replies.embedding"),
        "replies-3": (near, 1, "replies.embedding"),
    }
    assert {s["task_id"] for s in read["scored"]} == {"letters-1", "letters-2", "letters-3"}
    assert [(c["key"], c["score"]) for c in proposal["chosen"]] == [("2", far)]
    assert chosen == {"chosen-letters-2": "person", "chosen-replies-2": "sampling"}
