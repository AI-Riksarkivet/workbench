"""The migration to revision 11, over a database at revision 10 that holds exports and publishes not ended.

Revision 10 (`fixtures/schema_revision_10.sql`) kept a project's exports in its document, each written in the request that
asked for it, and a publish's plan without where its batches start. Each row here is as that release's code wrote it. Then
this release's Job, this release's store and doors, and a run.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from string import Template
from typing import Any

import psycopg
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from psycopg import sql

from annotator.api.v1.endpoints import projects
from annotator.core.config import AnnotatorSettings
from annotator.projects.models import ExportState, ProjectState, TaskState
from annotator.projects.runner import Runner
from annotator.state.store import AnnotatorStore
from services.annotator.tests.publish_corpus import Kept
from tests.postgres import StateDatabase


pytestmark = pytest.mark.parametrize("state_database", ["bare"], indirect=True)

REVISION_10 = Path(__file__).parent / "fixtures" / "schema_revision_10.sql"
AT = "2026-12-30T10:00:00Z"
TARGET = "annotations$acme"
PUBLISH = "0199a1b2c3d47e5f8a9b0c1d2e3f4a07"
TABLE = f"{TARGET}$vasa_{PUBLISH[:12]}"


def _batch(index: int, *, sent: bool = False, version: int | None = None) -> dict[str, Any]:
    return {"index": index, "start": index, "end": index + 1, "digest": "d" * 64 if sent else None, "first_sent_at": AT if sent else None, "version": version}


def _export(export_id: str, state: str, **over: Any) -> dict[str, Any]:
    return {
        "export_id": export_id,
        "target_id": "target",
        "kind": "lance",
        "location": "s3://exports/vasa",
        "uri": f"s3://exports/vasa/{export_id}.lance",
        "exported_at": AT,
        "started_by": "dex~henry",
        "state": state,
        "rows": 2,
        "batches": [_batch(0, sent=True, version=1), _batch(1)],
        "version": None,
        "error": None,
        "finished_at": None,
        "holder": None,
        "lease_until": None,
        **over,
    }


def _project(name: str, state: str, **over: Any) -> dict[str, Any]:
    return {"project_id": name, "tenant": "acme", "slug": "vasa", "state": state, "consensus_n": 1, "exports": [], "abandoned_publishes": [], **over}


def _publish(name: str, state: str, *batches: dict[str, Any], **over: Any) -> dict[str, Any]:
    pending = {
        "pending_publish_id": PUBLISH,
        "pending_publish_at": AT,
        "pending_target_namespace": TARGET,
        "pending_publish_by": "dex~henry",
        "pending_writes": {"table_id": TABLE, "batches": len(batches), "rows": len(batches), "planned": list(batches)},
    }
    return _project(name, state, **pending, **over)


def _at_revision_10(database: StateDatabase, *documents: dict[str, Any]) -> None:
    """A database that release's Job made, holding ``documents``, each project with two skipped items."""
    schema = Template(REVISION_10.read_text()).substitute(
        project_states=", ".join(f"'{s}'" for s in ProjectState), task_states=", ".join(f"'{s}'" for s in TaskState)
    )
    with database.connect() as conn, conn.transaction():
        conn.execute(sql.SQL("SET LOCAL ROLE {}").format(sql.Identifier(database.migrator_role)))
        conn.execute(schema.encode())
        conn.execute("INSERT INTO schema_revision (revision, digest, applied_at) VALUES (10, '3d06d0362ec85dce', now())")
        for document in documents:
            name = document["project_id"]
            conn.execute(
                "WITH classes AS (INSERT INTO ontologies (project_id, version, document) VALUES (%(id)s, annotator_ontology_version('{}'), '{}')) "
                "INSERT INTO projects (project_id, tenant, state, created_at, ontology_version, document) "
                "VALUES (%(id)s, 'acme', %(state)s, %(at)s, annotator_ontology_version('{}'), %(document)s)",
                {"id": name, "state": document["state"], "at": AT, "document": json.dumps(document)},
            )
            for n in range(2):
                task = {
                    "task_id": f"{name}-t{n}",
                    "project_id": name,
                    "state": "skipped",
                    "source": {"kind": "chunks", "keys": [f"k{n}"], "where": "lake~acme$notes"},
                    "media": {"kind": "image"},
                    "holders": ["dex~gina"],
                    "submitted_by": "dex~gina",
                    "submitted_at": AT,
                }
                conn.execute(
                    "INSERT INTO tasks (task_id, project_id, state, ontology_version, document) "
                    "VALUES (%s, %s, 'skipped', annotator_ontology_version('{}'), %s)",
                    (task["task_id"], name, json.dumps(task)),
                )


def test_each_export_a_project_held_is_a_row_and_one_cut_short_has_ended_and_cannot_go_on(
    state_database: StateDatabase, state_settings: AnnotatorSettings, state_app: Callable[..., FastAPI]
) -> None:
    exports = [
        _export("done", "written", version=2, finished_at=AT, batches=[_batch(0, sent=True, version=1), _batch(1, sent=True, version=2)]),
        _export("broke", "failed", error="the object store did not answer", finished_at=AT),
        _export("cut", "writing", holder="pod:1:abc", lease_until=AT),
    ]
    _at_revision_10(state_database, _project("held", "frozen", exports=exports), _project("none", "labeling"))

    state_database.migrate()

    app = state_app(projects.router)
    with TestClient(app) as client:
        held = client.get("/projects/held").json()
        none = client.get("/projects/none").json()
        portal = client.portal
        assert portal is not None
        claimed = portal.call(lambda: app.state.store.claim_exports("pod", 300, limit=5))
    said = {export["export_id"]: (export["state"], export["error"], export["resumable"]) for export in held["recent_exports"]}
    assert said == {
        "done": (ExportState.WRITTEN, None, False),
        "broke": (ExportState.FAILED, "the object store did not answer. Export again to start a new one.", False),
        "cut": (ExportState.FAILED, "The workbench was updated while this export was being written. Export again to start a new one.", False),
    }
    assert (none["recent_exports"], claimed) == ([], {})
    with state_database.connect() as conn:
        assert conn.execute("SELECT count(*) FROM projects WHERE document ? 'exports'").fetchone() == (0,)


@pytest.mark.asyncio
async def test_a_publish_not_ended_goes_on_where_nothing_was_sent_and_is_given_up_saying_so_where_a_batch_was(
    state_database: StateDatabase, state_settings: AnnotatorSettings
) -> None:
    """One whose batches were all unsent is planned again and written under the id it had. One with a batch sent, whether
    it was being written or had failed, has failed and says what to do: published again, it is a new table, and the old
    one is named on the project. One whose record was made before its run stopped ends as published."""
    record = {"table_id": TABLE, "namespace": TARGET, "version": 2, "publish_id": PUBLISH, "published_at": AT, "published_by": "dex~henry", "rows": 2}
    _at_revision_10(
        state_database,
        _publish("unsent", "publishing", _batch(0), _batch(1)),
        _publish("partly", "publishing", _batch(0, sent=True, version=1), _batch(1, sent=True)),
        _publish("failed", "publish_failed", _batch(0, sent=True, version=1), _batch(1), publish_error="the lakehouse did not answer"),
        _publish("recorded", "publishing", _batch(0, sent=True, version=1), _batch(1, sent=True, version=2), published=record),
    )

    state_database.migrate()

    store = await AnnotatorStore.open(state_settings)
    kept: dict[str, Kept] = {}
    runner = Runner(store, None, lease_seconds=300, redrive_seconds=30, concurrency=4, publisher_for=lambda subject: kept.setdefault(subject, Kept()))
    try:
        swept = await runner.sweep()
        await runner.idle()
        after = {name: await store.get_project(name) for name in ("unsent", "partly", "failed", "recorded")}
        for name in ("partly", "failed"):
            await store.fire_project(name, event="publish", actor="dex~henry", target_namespace=TARGET)
        await runner.sweep()
        await runner.idle()
        again = {name: await store.get_project(name) for name in ("partly", "failed")}
    finally:
        await store.close()

    assert sorted(swept) == ["recorded", "unsent"]
    unsent, recorded = after["unsent"], after["recorded"]
    assert unsent is not None and unsent.published is not None and recorded is not None
    assert (unsent.state, unsent.published.publish_id, unsent.published.rows) == (ProjectState.PUBLISHED, PUBLISH, 2)
    assert recorded.state is ProjectState.PUBLISHED
    for name in ("partly", "failed"):
        given_up, published = after[name], again[name]
        assert given_up is not None and published is not None and published.published is not None
        assert given_up.state is ProjectState.PUBLISH_FAILED
        assert given_up.publish_error == (
            f"The workbench was updated while this publish was partly written, so it was given up. What it wrote stays in {TABLE}. "
            "Publish again to write a new table."
        )
        [left] = given_up.abandoned_publishes
        assert (left.publish_id, left.table_id, left.version, left.batches_written, left.batches) == (PUBLISH, TABLE, 1, 1, 2)
        assert (published.state, published.published.rows) == (ProjectState.PUBLISHED, 2)
        assert published.published.publish_id != PUBLISH


def test_a_pod_of_the_earlier_release_still_serving_may_write_a_project_and_neither_an_export_nor_a_plan_in_it(
    state_database: StateDatabase, state_settings: AnnotatorSettings
) -> None:
    _at_revision_10(state_database, _project("p", "frozen"))
    state_database.migrate()

    def write(document: dict[str, Any]) -> None:
        with state_database.connect() as conn:
            conn.execute("UPDATE projects SET document = %s WHERE project_id = 'p'", (json.dumps(document),))

    write(_project("p", "frozen", title="Renamed"))
    with pytest.raises(psycopg.errors.CheckViolation, match="projects_hold_no_exports"):
        write(_project("p", "frozen", exports=[_export("new", "writing")]))
    with pytest.raises(psycopg.errors.CheckViolation, match="projects_plan_says_its_table"):
        write(_publish("p", "frozen", _batch(0)))
