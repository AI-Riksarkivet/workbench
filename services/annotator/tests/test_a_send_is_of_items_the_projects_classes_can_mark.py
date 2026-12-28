"""A send is of items the project's classes can mark, and each item carries what its classes mean.

An item is done once its regions carry its project's classes, so an item no class can mark (a text sent to a project of
boxes) could be opened and never labelled. The send refuses it, naming it and what would mark it, and writes nothing; a
change of the classes that would leave such an item among those nobody has started is refused the same way. A class
says what it means and names an example of it, which the item captures with the class (ADR 0006), so a person labels by
the meaning the item was sent under.

Driven over HTTP on the real state store: a project created at its door, the items sent, and the listing read back.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import psycopg
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from psycopg.types.json import Jsonb

from annotator.api.security import current_subject, get_authorizer, get_checker
from annotator.api.v1.endpoints import project_events, projects, tasks
from annotator.core.config import AnnotatorSettings
from annotator.projects.ontology import MAX_MEANING
from annotator.text import MAX_UNIT_KEY
from services.annotator.tests.conftest import work_sources
from tests.postgres import StateDatabase
from workbench.media.deps import get_state
from workbench.media.state import AppState


@pytest.fixture
def client(state_app: Callable[..., FastAPI], tmp_path: Path) -> Iterator[TestClient]:
    """The project and send doors, every role held, on a deployment with no default dataset: the items name none."""

    async def checker(**_kw: Any) -> bool:
        return True

    app = state_app(projects.router, project_events.router, tasks.router)
    app.dependency_overrides[get_checker] = lambda: checker
    app.dependency_overrides[get_authorizer] = lambda: None
    app.dependency_overrides[current_subject] = lambda: "gina"
    state = AppState(settings=AnnotatorSettings.model_validate({"WORKBENCH_SOURCES": work_sources(tmp_path)}))
    app.dependency_overrides[get_state] = lambda: state
    with TestClient(app) as opened:
        yield opened


def _project(client: TestClient, *classes: dict[str, Any]) -> str:
    made = client.post("/projects", json={"tenant": "acme", "slug": "vasa", "ontology": {"classes": list(classes)}})
    assert made.status_code == 201, made.text
    return made.json()["project_id"]


def _send(client: TestClient, project: str, **kinds: str) -> Any:
    items = [{"source": {"kind": "chunks", "keys": [key]}, "media": {"kind": kind}} for key, kind in kinds.items()]
    return client.post(f"/projects/{project}/items", json={"items": items})


def _held(client: TestClient, project: str) -> list[dict[str, Any]]:
    return client.get(f"/projects/{project}/tasks", params={"include": "details"}).json()["details"]


def test_items_no_class_can_mark_are_refused_by_name_every_kind_at_once_and_nothing_is_written(client: TestClient) -> None:
    project = _project(client, {"name": "figure", "tools": ["bbox"]}, {"name": "stamp", "tools": ["bbox", "polygon"]})

    sent = _send(client, project, page="image", note="text", tape="audio", letter="text")

    assert sent.status_code == 409, sent.text
    assert sent.json()["detail"] == (
        "nothing was sent: the classes are marked as Rectangle or Polygon, which cannot mark a recording (tape) or a text (note, letter). "
        "A recording needs a class marked as Segment, Tag or Text; a text needs a class marked as Tag or Text"
    )
    assert _held(client, project) == []


def _relabel(client: TestClient, project: str, *classes: dict[str, Any]) -> Any:
    return client.patch(f"/projects/{project}/ontology", json={"ontology": {"classes": list(classes)}})


def test_a_change_of_the_classes_that_leaves_an_unstarted_item_unmarkable_is_refused_and_nothing_is_written(client: TestClient) -> None:
    spans = {"name": "person", "tools": ["text"]}
    project = _project(client, spans)
    assert _send(client, project, **{f"note-{i:02d}": "text" for i in range(12)}).status_code == 201

    changed = _relabel(client, project, {"name": "figure", "tools": ["bbox"]})

    assert changed.status_code == 409, changed.text
    named = ", ".join(f"note-{i:02d}" for i in range(10))
    assert changed.json()["detail"] == (
        "the labels were not changed, because of items nobody has started yet: the classes are marked as Rectangle, "
        f"which cannot mark a text ({named} and 2 more). A text needs a class marked as Tag or Text"
    )
    assert [c["name"] for c in client.get(f"/projects/{project}").json()["project"]["ontology"]["classes"]] == ["person"]
    assert {c["name"] for item in _held(client, project) for c in item["ontology"]["classes"]} == {"person"}


def test_items_the_classes_could_not_mark_before_a_change_hold_none_back(client: TestClient, state_database: StateDatabase) -> None:
    """A project may hold such items from before a send refused them: its classes are still put right one word at a time."""
    project = _project(client, {"name": "person", "tools": ["text"]})
    assert _send(client, project, note="text").status_code == 201
    boxes = {"classes": [{"name": "figure", "tools": ["bbox"]}]}
    with psycopg.connect(host=state_database.host, port=state_database.port, user=state_database.user, dbname=state_database.database) as conn:
        conn.execute("UPDATE projects SET document = jsonb_set(document, '{ontology}', %s) WHERE project_id = %s", (Jsonb(boxes), project))

    changed = _relabel(client, project, {"name": "figure", "tools": ["bbox"], "meaning": "Anyone drawn whole."})

    assert changed.status_code == 200, changed.text
    assert [c["meaning"] for item in _held(client, project) for c in item["ontology"]["classes"]] == ["Anyone drawn whole."]


def test_an_item_someone_has_started_holds_no_change_of_the_classes_back(client: TestClient) -> None:
    project = _project(client, {"name": "person", "tools": ["text"]})
    assert _send(client, project, note="text").status_code == 201
    [item] = _held(client, project)
    claimed = client.post(f"/tasks/{item['task_id']}/events", json={"event": "claim"})
    assert claimed.status_code == 200, claimed.text

    changed = _relabel(client, project, {"name": "figure", "tools": ["bbox"]})

    assert changed.status_code == 200, changed.text


def test_a_class_of_any_shape_beside_a_class_of_boxes_takes_any_item(client: TestClient) -> None:
    project = _project(client, {"name": "figure", "tools": ["bbox"]}, {"name": "anything", "tools": []})

    sent = _send(client, project, tape="audio", note="text")

    assert sent.status_code == 201, sent.text


@pytest.mark.parametrize(
    ("kind", "tools", "taken"),
    [
        pytest.param("text", ["text"], True, id="a-text-by-its-spans"),
        pytest.param("text", ["tag"], True, id="a-text-as-a-whole"),
        pytest.param("audio", ["segment"], True, id="a-recording-by-its-regions"),
        pytest.param("audio", ["mask"], False, id="a-recording-has-no-picture"),
        pytest.param("video", ["bbox"], True, id="a-film-by-its-frames"),
        pytest.param("video", ["segment"], True, id="a-film-by-its-regions"),
        pytest.param("image", ["segment"], False, id="a-picture-has-no-time"),
        pytest.param("image", ["segment", "polyline"], True, id="one-shape-of-several-is-enough"),
        pytest.param("audio", [], True, id="a-class-of-any-shape"),
        pytest.param("audio", None, True, id="a-project-with-no-classes"),
    ],
)
def test_an_item_is_taken_where_one_class_can_mark_its_media(client: TestClient, kind: str, tools: list[str] | None, taken: bool) -> None:
    project = _project(client, *([] if tools is None else [{"name": "thing", "tools": tools}]))

    sent = _send(client, project, item=kind)

    assert sent.status_code == (201 if taken else 409), sent.text
    assert len(_held(client, project)) == (1 if taken else 0)


def test_what_a_class_means_and_its_example_are_on_each_item_as_it_was_sent(client: TestClient) -> None:
    seal = {
        "name": "seal",
        "tools": ["bbox"],
        "meaning": "Wax or paper, whole or broken.",
        "example": {"dataset": "scans~acme$pages", "key": "letter-001/0", "table": "replies"},
    }
    project = _project(client, seal)
    assert _send(client, project, page="image").status_code == 201

    [item] = _held(client, project)

    [held] = item["ontology"]["classes"]
    assert (held["meaning"], held["example"]) == (seal["meaning"], seal["example"])


@pytest.mark.parametrize(
    ("said", "field"),
    [
        ({"meaning": "m" * (MAX_MEANING + 1)}, "body.ontology.classes.0.meaning"),
        ({"example": {"dataset": "scans~acme$pages", "key": "k" * (MAX_UNIT_KEY + 1)}}, "body.ontology.classes.0.example.key"),
    ],
    ids=["a-meaning-past-its-bound", "an-example-no-door-would-open"],
)
def test_a_meaning_or_an_example_no_reader_could_use_is_refused_by_its_field(client: TestClient, said: dict[str, Any], field: str) -> None:
    refused = client.post("/projects", json={"tenant": "acme", "slug": "vasa", "ontology": {"classes": [{"name": "seal", **said}]}})

    assert refused.status_code == 422, refused.text
    assert [e["field"] for e in refused.json()["errors"]] == [field]
