"""The annotator names the tables the labels of a dataset's items were published to, to a reader of both the dataset and
the project: what the viewer asks where no lineage could say (`viewer.services.published_labels`).

Driven over HTTP on the real state store, the dataset in a source outside the lakehouse.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pyarrow as pa
from fastapi import FastAPI
from fastapi.testclient import TestClient

from annotator.api.security import _deps, current_subject, get_authorizer, get_checker
from annotator.api.v1.endpoints.published import router
from annotator.core.config import AnnotatorSettings
from annotator.projects.models import AnnotationProject, ItemSource, MediaRef, PublishRecord, Task, TaskState
from annotator.state.store import AnnotatorStore
from tests.media_catalog import write_table
from workbench.governed.token_exchange import LakehouseCaller
from workbench.media.deps import get_state
from workbench.media.state import AppState


DATASET = "scans~acme$demo"
NOW = datetime(2026, 12, 1, tzinfo=UTC)


class _Views:
    """The one question asked of the authorization store here: which projects a person may view."""

    async def list_objects(self, *, user: str, relation: str, object_type: str) -> list[str]:
        assert (relation, object_type) == ("can_view", "project")
        return {"gina": ["project:old", "project:new", "project:drawing", "project:elsewhere"], "ida": ["project:old"]}.get(user, [])


async def _seed(store: AnnotatorStore) -> None:
    for project_id, dataset, published in (
        ("old", DATASET, 0),
        ("new", DATASET, 1),
        ("hers", DATASET, 2),
        ("elsewhere", "scans~acme$other", 3),
        ("drawing", DATASET, None),
    ):
        record = None
        if published is not None:
            table = f"annotations$acme${project_id}_0"
            record = PublishRecord(
                table_id=table, namespace="annotations$acme", version=1, publish_id="0" * 32, published_at=NOW + timedelta(days=published), published_by="gina"
            )
        await store.create_project(AnnotationProject(project_id=project_id, tenant="acme", slug=project_id, published=record))
        source = ItemSource(kind="chunks", keys=["doc0"], where=dataset)
        await store.send_tasks(
            project_id, [Task(task_id=f"t-{project_id}", project_id=project_id, state=TaskState.ACCEPTED, source=source, media=MediaRef(kind="image"))]
        )


def test_the_tables_of_the_projects_a_reader_may_view_are_named_the_latest_published_first(state_app: Callable[..., FastAPI], tmp_path: Path) -> None:
    write_table(tmp_path, ["acme", "demo", "chunks"], pa.table({"doc_id": ["doc0"]}), descriptor={"identity": {"key_fields": ["doc_id"]}})
    settings = AnnotatorSettings.model_validate(
        {
            "WORKBENCH_SOURCES": [
                {"kind": "namespace", "name": "scans", "impl": "dir", "properties": {"root": str(tmp_path)}, "annotatable": True},
                {"kind": "rask", "name": "lake", "uri": "http://127.0.0.1:9"},
            ]
        }
    )
    app = state_app(router)
    who = {"subject": "gina"}

    async def checker(*, user: str, relation: str, obj: str) -> bool:
        return not (user == "hal" and obj == "source:scans")

    app.dependency_overrides[get_checker] = lambda: checker
    app.dependency_overrides[get_authorizer] = _Views
    app.dependency_overrides[current_subject] = lambda: who["subject"]
    app.dependency_overrides[_deps.lakehouse_caller] = lambda: LakehouseCaller(subject=who["subject"])
    state = AppState(settings=settings)
    app.dependency_overrides[get_state] = lambda: state
    with TestClient(app) as client:
        assert client.portal is not None
        client.portal.call(_seed, app.state.store)
        answers = {}
        for subject in ("gina", "ida", "hal"):
            who["subject"] = subject
            answers[subject] = client.get("/published", params={"dataset": DATASET})

    assert answers["gina"].json() == {"tables": ["lake~annotations$acme$new_0", "lake~annotations$acme$old_0"], "more": False}
    assert answers["ida"].json() == {"tables": ["lake~annotations$acme$old_0"], "more": False}
    assert (answers["hal"].status_code, answers["hal"].json()["detail"]) == (403, "hal may not read source 'scans'")
