"""A project's classes may stand under one another, and one may only group those under it.

Driven over HTTP on the real state store: the project made at its door, its item worked at the canvas's doors, the
listing read back, and a model asked at the stand-in endpoint. What a class takes from those above it, and what makes no
tree, are the ontology's own (`test_label_ontology.py`); what a publish says of them, the published table's.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import httpx
import pyarrow as pa
import pytest
from fastapi.testclient import TestClient

from annotator.model_endpoint import stand_in
from annotator.projects.ontology import LabelClass
from tests.arrow_answer import read_table
from tests.model_item import DATASET, DOC, QUERY, UNIT, WORK, Build
from workbench.arrow_ipc import encode_arrow_stream


CLASSES = [
    LabelClass(name="Document", group=True, tools=["bbox"]),
    LabelClass(name="Letter", parent="Document", group=True),
    LabelClass(name="Private letter", parent="Letter"),
    LabelClass(name="Official letter", parent="Letter"),
    LabelClass(name="Seal"),
]
REFUSED = "Letter only groups classes: choose one under it, such as Private letter"


def _box(label: str) -> dict[str, Any]:
    return {"id": "new", "shape_type": "bbox", "x": 1, "y": 1, "width": 5, "height": 5, "label": label}


def _work(client: TestClient) -> httpx.Response:
    return client.get(f"/api/annotations/{UNIT}", params=WORK)


def _saved(client: TestClient, **change: Any) -> httpx.Response:
    at = int(_work(client).headers["X-Annotations-Version"])
    return client.post(f"/api/annotations/{UNIT}", params=WORK, json={"base_version": at, **change})


def _relabelled(client: TestClient) -> httpx.Response:
    assert _saved(client, inserts=[_box("Private letter")]).status_code == 200
    return _saved(client, edits=[{"id": "new", "label": "Letter"}])


def _tagged(client: TestClient) -> httpx.Response:
    return client.post("/api/annotations/tags", params=WORK, json={"adds": [{"doc_id": DOC, "keys": [0, 19], "labels": ["Letter"]}]})


def _imported(client: TestClient) -> httpx.Response:
    body = encode_arrow_stream(pa.table({"shape_type": ["bbox"], "label": ["Letter"]}))
    return client.post("/tasks/t1/import", content=body, params=QUERY)


def _suggested(client: TestClient) -> httpx.Response:
    item = {"source": {"kind": "chunks", "keys": ["b/0/19"], "where": DATASET}, "media": {"kind": "image"}, "prediction": [_box("Letter")]}
    return client.post("/projects/p1/items", json={"items": [item]})


@pytest.mark.parametrize(
    "door",
    [
        pytest.param(lambda client: _saved(client, inserts=[_box("Letter")]), id="a-new-shape"),
        pytest.param(_relabelled, id="a-shapes-new-class"),
        pytest.param(_tagged, id="a-tag"),
        pytest.param(_imported, id="an-import"),
        pytest.param(_suggested, id="a-suggestion-sent-with-an-item"),
    ],
)
def test_a_class_that_only_groups_is_refused_by_name_at_every_door_that_takes_a_label(client_for: Build, door: Callable[[TestClient], httpx.Response]) -> None:
    client = client_for(None, classes=CLASSES)

    refused = door(client)

    assert refused.status_code in {400, 409, 422}, refused.text
    assert REFUSED in refused.json()["detail"], refused.text
    assert "Letter" not in read_table(_work(client)).column("label").to_pylist()


def test_items_are_listed_by_a_class_with_every_class_under_it(client_for: Build) -> None:
    client = client_for(None, classes=CLASSES, more_docs=["b"])
    assert _saved(client, inserts=[_box("Private letter")]).status_code == 200

    def listed(label: str) -> list[str]:
        page = client.get("/projects/p1/tasks", params={"include": "details", "label": label}).json()
        return [item["task_id"] for item in page["details"]]

    assert {label: listed(label) for label in ("Document", "Letter", "Private letter", "Official letter")} == {
        "Document": ["t1"],
        "Letter": ["t1"],
        "Private letter": ["t1"],
        "Official letter": [],
    }


def test_a_model_is_told_only_the_classes_a_label_may_carry(client_for: Build, endpoint: str, asks: list[dict[str, Any]]) -> None:
    client = client_for(endpoint, classes=CLASSES)

    answer = client.post(f"/api/assist/{UNIT}", params=QUERY, json={"task_id": "t1", "model": stand_in.DETECTOR})

    assert answer.status_code == 200, answer.text
    assert [ask["body"]["classes"] for ask in asks if ask["path"] == "/v1/proposals"] == [["Private letter", "Official letter", "Seal"]]


def test_a_model_that_names_a_class_that_only_groups_has_its_shape_kept_with_no_class(
    client_for: Build, endpoint: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = client_for(endpoint, classes=CLASSES)
    monkeypatch.setattr(stand_in, "_label", lambda ask: "Letter")

    answer = client.post(f"/api/assist/{UNIT}", params=QUERY, json={"task_id": "t1", "model": stand_in.DETECTOR}).json()

    assert ([p["label"] for p in answer["proposals"]], answer["dropped"]) == ([""], [])


def test_a_project_made_with_classes_that_make_no_tree_is_refused_naming_them(client_for: Build) -> None:
    classes = [{"name": "Letter", "parent": "Document"}]

    refused = client_for(None).post("/projects", json={"tenant": "acme", "slug": "vasa", "ontology": {"classes": classes}})

    assert refused.status_code == 422, refused.text
    assert "class 'Letter' stands under 'Document', which is not a class of this list" in refused.text
