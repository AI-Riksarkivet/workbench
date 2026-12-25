"""A read of the annotator's that finds its dataset's tables changed since it was opened is answered by what stands.

A pipeline writes a column to the dataset, or stamps it anew, while the annotator holds it open. Driven through the real
doors over HTTP on a real PostgreSQL and real pylance tables: finding similar items, reading and proposing by sampling,
asking a model, and sending an item each answer as they did before.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path

import httpx
import lance
import pytest
from fastapi.testclient import TestClient

from annotator.model_endpoint import stand_in
from tests.media_catalog import namespace_client
from tests.model_item import DATASET, DOC, Build
from workbench.lancekit import registry


#: The documents of tasks t2 and t3, beside t1's (`DOC`), and one no task of the project is of.
MORE_DOCS = ("b" * 16, "c" * 16)
VECTORS = {DOC: [1.0, 0.0], MORE_DOCS[0]: [1.0, 0.1], MORE_DOCS[1]: [0.0, 1.0]}
QUERY = {"project": "p1", "task": "t1", "dataset": DATASET}


def _similar(client: TestClient) -> httpx.Response:
    return client.get("/projects/p1/tasks/t1/similar")


def _sampled(client: TestClient) -> httpx.Response:
    return client.post("/projects/p1/sampling/reads", json={"task_ids": ["t2", "t3"]})


def _proposed(client: TestClient) -> httpx.Response:
    keys = [f"{doc}/0/19" for doc in MORE_DOCS]
    return client.post("/projects/p1/sampling/proposals", json={"dataset": DATASET, "keys": keys, "count": 1})


def _asked_of_a_model(client: TestClient) -> httpx.Response:
    return client.post(f"/api/assist/{DOC}/0/19", params=QUERY, json={"model": stand_in.DETECTOR, "task_id": "t1", "prompt": "a seal"})


@pytest.mark.parametrize("read", [_similar, _sampled, _proposed, _asked_of_a_model])
def test_a_read_of_tables_that_gained_a_column_is_answered(
    client_for: Build, endpoint: str, tmp_path: Path, read: Callable[[TestClient], httpx.Response]
) -> None:
    client = client_for(endpoint, more_docs=MORE_DOCS, vectors=VECTORS, confidences={MORE_DOCS[0]: 0.1}, scored_by=stand_in.SCORER)
    assert client.patch("/projects/p1", json={"sampling": "mix", "sampling_model": stand_in.SCORER}).status_code == 200
    before = read(client)
    for table in ("chunks", "frames"):
        lance.dataset(namespace_client=namespace_client(tmp_path), table_id=["acme", "proj1", table]).add_columns({"more": "1"})

    after = read(client)

    assert (before.status_code, after.status_code) == (200, 200), after.text


def test_an_item_is_sent_from_a_dataset_stamped_anew(client_for: Build, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """The send reads no table, so it learns of the stamp by looking, which it does here each time."""
    client = client_for(None, more_docs=MORE_DOCS)
    items = [{"source": {"kind": "chunks", "keys": [f"{doc}/0/19"], "where": DATASET}, "media": {"kind": "image"}} for doc in MORE_DOCS]
    for task in ("t2", "t3"):
        assert client.delete(f"/projects/p1/tasks/{task}").status_code == 200
    assert client.post("/projects/p1/items", json={"items": items[:1]}).status_code == 201
    chunks = lance.dataset(namespace_client=namespace_client(tmp_path), table_id=["acme", "proj1", "chunks"])
    stamp = json.loads((chunks.schema.metadata or {})[b"lance_media.descriptor"])
    chunks.update_schema_metadata({"lance_media.descriptor": json.dumps({**stamp, "display": {"title": ["doc_id"]}})})
    monkeypatch.setattr(registry, "ABSENT_RECHECK_S", 0)

    sent = client.post("/projects/p1/items", json={"items": items[1:]})

    assert sent.status_code == 201, sent.text
