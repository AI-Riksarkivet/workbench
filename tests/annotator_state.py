"""A task's work as the annotator keeps it, read in a test through the running app's own store: the annotator answers a
client the work only as the canvas reads it (the annotations door's Arrow), so what a test checks of the draft itself
(its revision, its links, a shape's every field) is read where it is kept."""

from __future__ import annotations

from typing import Any, cast

import psycopg
from fastapi import FastAPI
from fastapi.testclient import TestClient
from psycopg.types.json import Jsonb

from annotator.state.store import AnnotatorStore
from tests.postgres import StateDatabase


def stored_draft(client: TestClient, task_id: str) -> dict[str, Any] | None:
    """Task ``task_id``'s draft as the store holds it, in its JSON form, or None before the first save."""
    portal = client.portal
    assert portal is not None, "the client is not running the app"
    store: AnnotatorStore = cast("FastAPI", client.app).state.store
    draft = portal.call(store.get_draft, task_id)
    return None if draft is None else draft.model_dump(mode="json")


def stored_work(client: TestClient, task_id: str) -> dict[str, Any]:
    """Task ``task_id``'s draft as the store holds it, which the test has written."""
    draft = stored_draft(client, task_id)
    assert draft is not None, f"task {task_id} holds no draft"
    return draft


def plant_classes(database: StateDatabase, project_id: str, classes: dict[str, Any]) -> None:
    """Make ``classes`` the project's now, as another release may have stored them and whatever a request may store today."""
    with psycopg.connect(host=database.host, port=database.port, user=database.user, dbname=database.database) as conn:
        conn.execute(
            "WITH kept AS (INSERT INTO ontologies (project_id, version, document) SELECT %(project)s, annotator_ontology_version(%(said)s), %(said)s "
            "RETURNING version) UPDATE projects SET ontology_version = kept.version FROM kept WHERE project_id = %(project)s",
            {"project": project_id, "said": Jsonb(classes)},
        )
