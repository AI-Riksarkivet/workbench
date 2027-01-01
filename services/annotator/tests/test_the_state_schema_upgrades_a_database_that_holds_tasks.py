"""A database the previous annotator filled upgrades in place at the next release's migration, and the data manager reads it.

The release's migration Job applies the schema (`annotator.state.migrate`), so an upgrade is that apply over rows an
earlier release wrote, made by the request role as that release applied its schema at every start: the listing's columns are generated from each document by Postgres, so the rows already there get
them as the columns are added, and the steps that rewrite a document name the label format of each draft written
before the version was named (1), which the database then holds every draft to name, and move it to label format 2,
a film's float seconds becoming microseconds in the time base 1/1000000, then to 3, whose drafts hold what 2's do. Driven on the real PostgreSQL fixture: each earlier
release's schema (`fixtures/schema_before_the_data_manager.sql`, the release before the data manager, and
`fixtures/schema_at_the_data_manager.sql`, the data manager's own, before a draft said whether it holds work) and documents
shaped as its code wrote them (no `sent_at`; one item never touched, so with no transition at all; one whose instant
carries no offset), then this release's migration, and its schema applied again, under a session TimeZone far from UTC, then the listing
over HTTP.

An item an earlier release sent records no send instant. Its `sent` is unknown, and answered as unknown (it sorts last
and falls outside a range on the send date), never filled from its first transition, which is a claim's instant and
would place the item in a range it was not sent in.
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
from collections.abc import Callable
from pathlib import Path
from string import Template
from typing import Any

import numpy as np
import psycopg
import pycocotools.mask as coco
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image
from psycopg import sql

from annotator.api.security import current_subject, get_authorizer, get_checker
from annotator.api.v1.endpoints import projects, tasks
from annotator.api.v1.endpoints.project_events import router
from annotator.core.config import AnnotatorSettings
from annotator.projects.label_format import LABEL_FORMAT_VERSION
from annotator.projects.models import AnnotationProject, ExportState, ProjectState, Shape, Task, TaskState
from annotator.state.migrate import MIGRATION_LOCK, MigrationRefused
from annotator.state.store import AnnotatorStore
from annotator.text import MAX_ID
from tests.annotator_state import stored_work
from tests.postgres import StateDatabase


FIXTURES = Path(__file__).parent / "fixtures"
SCHEMA = Path(__file__).parents[1] / "src" / "annotator" / "state" / "schema.sql"
SUBMITTED = "2026-11-10T09:30:00Z"
LONG_ID = "y" * (MAX_ID + 904)


#: Classes as the earlier release wrote them, in a project and in the copy each of its items captured. Past every bound a
#: request is now held to (a class's colour), as that release took them: a stored document is read as it was written.
CLASSES = [{"name": "seal", "colour": "c" * 100, "transcribe": False}, {"name": "line", "transcribe": True}]


def _task(task_id: str, state: str, **over: Any) -> dict[str, Any]:
    """A task document as the previous release wrote it: every field its model held, and no `sent_at`."""
    return {
        "task_id": task_id,
        "project_id": "p1",
        "state": state,
        "assignee": None,
        "lease_expires_at": None,
        "source": {"kind": "chunks", "keys": [task_id], "where": "lake~acme$pages", "dataset_version": None, "table": None},
        "media": {"kind": "image", "width": None, "height": None},
        "review_required": True,
        "lease_seconds": 1800,
        "ontology": {"kind": "", "modality": "image", "classes": CLASSES, "relations": [], "allow_empty": False},
        "prediction": [],
        "replica_of": None,
        "holders": [],
        "submitted_by": None,
        "submitted_at": None,
        "reviewed_by": None,
        "reviewed_at": None,
        "review_action": None,
        "review_notes": [],
        "transitions": [],
        "transitions_dropped": 0,
        "review_notes_dropped": 0,
        "lead_time_seconds": 0.0,
        "skipped_reason": None,
        **over,
    }


#: A brush mask's alpha as the canvas painted it before label format 4, 4 rows by 6 columns: a stroke at full alpha, its
#: anti-aliased edge fading to the faintest alpha, 1, which format 3 published as in the mask, beside pixels at 0.
ALPHA = np.array(
    [
        [0, 1, 200, 255, 60, 0],
        [0, 200, 255, 255, 200, 0],
        [60, 255, 255, 200, 1, 0],
        [0, 60, 0, 0, 0, 1],
    ],
    np.uint8,
)


def _png(alpha: np.ndarray) -> str:
    """The mask as label format 3 held it, a base64 PNG `data:` URL of a white picture with ``alpha``, as the canvas's
    `toDataURL` wrote it."""
    picture = np.full((*alpha.shape, 4), 255, np.uint8)
    picture[..., 3] = alpha
    out = io.BytesIO()
    Image.fromarray(picture, "RGBA").save(out, format="PNG")
    return "data:image/png;base64," + base64.b64encode(out.getvalue()).decode()


def _fill_as_the_previous_release(database: StateDatabase, previous: Path) -> None:
    schema = Template(previous.read_text()).substitute(
        project_states=", ".join(f"'{s}'" for s in ProjectState), task_states=", ".join(f"'{s}'" for s in TaskState)
    )
    # Past every bound a request is now held to (a source's keys, a shape id, a link's name), as `CLASSES` is.
    ontology = {"modality": "video", "classes": CLASSES}
    project = {"project_id": "p1", "tenant": "acme", "warehouse": "", "slug": "vasa", "state": "labeling", "consensus_n": 1, "ontology": ontology}
    claim = {"at": "2026-11-10T09:00:00Z", "by": "dex~ann", "event": "claim", "from": "unassigned", "to": "claimed"}
    submit = {"at": SUBMITTED, "by": "dex~ann", "event": "submit", "from": "claimed", "to": "in_review"}
    tasks = [
        _task("a-untouched", "unassigned", source={"kind": "chunks", "keys": [f"k{i}-" + "k" * 5000 for i in range(70)], "where": "w" * 600}),
        _task(
            "b-submitted",
            "in_review",
            media={"kind": "video", "width": None, "height": None},
            holders=["dex~ann"],
            submitted_by="dex~ann",
            submitted_at=SUBMITTED,
            transitions=[claim, submit],
            # A model's box sent with the film, on its frames 1 and 2 at 25 fps.
            prediction=[{"shape_id": "p-box", "shape_type": "bbox", "label": "seal", "t_start": 0.04, "t_end": 0.08, "source": "bulk"}],
        ),
        # An instant with no offset: the store never stamps one, and the models would carry one written by hand. It names
        # no instant without the session's TimeZone, so it is read as none, whatever the session. Its picture's predicted
        # box carries the zero seconds format 1 wrote for every row.
        _task(
            "c-no-offset",
            "in_review",
            holders=["dex~bo"],
            submitted_by="dex~bo",
            submitted_at="2026-11-10T09:45:00",
            prediction=[
                {"shape_id": "p-picture", "shape_type": "bbox", "t_start": 0.0, "t_end": 0.0, "source": "bulk"},
                {"shape_id": "p-ink", "shape_type": "mask", "x": 1.0, "y": 1.0, "width": 6.0, "height": 4.0, "mask": _png(ALPHA), "source": "bulk"},
            ],
        ),
    ]
    draft = {
        "task_id": "b-submitted",
        "project_id": "p1",
        "author": "dex~ann",
        "revision": 1,
        "links": [{"name": "n" * 600, "from_shape": "s1", "to_shape": LONG_ID}],
        "origin": "human",
        "shapes": [
            # A keyframe of the film at 1.32 s, in label format 1's float32 seconds.
            {"shape_id": "s1", "shape_type": "bbox", "label": "seal", "t_start": 1.32, "t_end": 1.32},
            {"shape_id": LONG_ID, "shape_type": "bbox", "label": "seal"},
            # Whole-item tags as an earlier release wrote them, one carrying text and format 1's zero seconds, one a model's
            # proposal.
            {"shape_id": "t-said", "shape_type": "tag", "label": "seal", "text": "a seal in red wax", "t_start": 0.0, "t_end": 0.0},
            {"shape_id": "t-proposed", "shape_type": "tag", "label": "seal", "status": "prediction"},
            # A brush mask over its box, a PNG picture until label format 4.
            {"shape_id": "m-ink", "shape_type": "mask", "label": "seal", "x": 2.0, "y": 3.0, "width": 6.0, "height": 4.0, "mask": _png(ALPHA)},
        ],
    }
    # The release made the database's objects as its request role, the database's owner then; the platform's
    # provisioning, converged on its next run, makes the migrator its owner.
    with _connect(database) as conn:
        conn.execute(sql.SQL("ALTER DATABASE {} OWNER TO {}").format(sql.Identifier(database.database), sql.Identifier(database.request_role)))
    with _connect(database) as conn:
        conn.execute(sql.SQL("SET ROLE {}").format(sql.Identifier(database.request_role)))
        conn.execute(schema.encode())
        conn.execute("RESET ROLE")
        conn.execute(sql.SQL("ALTER DATABASE {} OWNER TO {}").format(sql.Identifier(database.database), sql.Identifier(database.migrator_role)))
        # Every later session (the service's own) runs fourteen hours from UTC.
        conn.execute(sql.SQL("ALTER DATABASE {} SET timezone TO 'Pacific/Kiritimati'").format(sql.Identifier(database.database)))
        conn.execute(
            "INSERT INTO projects (project_id, tenant, state, created_at, document) VALUES ('p1', 'acme', 'labeling', now(), %s)", (json.dumps(project),)
        )
        for task in tasks:
            conn.execute(
                "INSERT INTO tasks (task_id, project_id, state, assignee, lease_expires_at, replica_of, document) VALUES (%s, 'p1', %s, NULL, NULL, NULL, %s)",
                (task["task_id"], task["state"], json.dumps(task)),
            )
        conn.execute("INSERT INTO drafts (task_id, revision, document) VALUES ('b-submitted', 1, %s)", (json.dumps(draft),))
        # The save that wrote revision 1 moved the keyframe from frame 269,999 of the film (10,799.96 s), as float32 held it.
        undo = {
            "restore": [
                {"shape_id": "s1", "shape_type": "bbox", "label": "seal", "t_start": 10799.9599609375, "t_end": 10799.9599609375},
                {"shape_id": "m-ink", "shape_type": "mask", "label": "seal", "x": 0.0, "y": 0.0, "width": 6.0, "height": 4.0, "mask": _png(ALPHA)},
            ]
        }
        conn.execute(
            "INSERT INTO draft_history (task_id, revision, saved_at, author, shapes, bytes, undo) VALUES ('b-submitted', 1, %s, 'dex~ann', 4, 0, %s)",
            (SUBMITTED, json.dumps(undo)),
        )
        # A draft whose every shape was taken away again: it holds no work.
        emptied = {**draft, "task_id": "c-no-offset", "author": "dex~bo", "links": [], "shapes": []}
        conn.execute("INSERT INTO drafts (task_id, revision, document) VALUES ('c-no-offset', 2, %s)", (json.dumps(emptied),))


@pytest.mark.parametrize("state_database", ["bare"], indirect=True)
@pytest.mark.parametrize("previous", ["schema_before_the_data_manager.sql", "schema_at_the_data_manager.sql"])
def test_a_database_the_previous_release_filled_is_upgraded_twice_and_listed_counted_and_sorted(
    previous: str, state_database: StateDatabase, state_settings: AnnotatorSettings, state_app: Callable[..., FastAPI]
) -> None:
    _fill_as_the_previous_release(state_database, FIXTURES / previous)
    state_database.migrate()
    with _connect(state_database) as conn:
        stamped = conn.execute("SELECT task_id, document -> 'format_version' FROM drafts ORDER BY task_id").fetchall()
        times = conn.execute(
            "SELECT 'draft', s FROM drafts d, jsonb_array_elements(d.document -> 'shapes') s WHERE d.task_id = 'b-submitted' "
            "UNION ALL SELECT 'undo', s FROM draft_history h, jsonb_array_elements(h.undo -> 'restore') s "
            "UNION ALL SELECT 'prediction', s FROM tasks t, jsonb_array_elements(t.document -> 'prediction') s"
        ).fetchall()
    with pytest.raises(psycopg.errors.CheckViolation), _connect(state_database) as conn:
        conn.execute("UPDATE drafts SET document = document - 'format_version' WHERE task_id = 'b-submitted'")
    # A pod of the earlier release, still serving as the Job ends, writes the whole document it knows.
    for table in ("projects", "tasks"):
        with pytest.raises(psycopg.errors.CheckViolation), _connect(state_database) as conn:
            conn.execute(sql.SQL("UPDATE {} SET document = jsonb_set(document, '{{ontology}}', '{{}}')").format(sql.Identifier(table)))

    async def allow(**_kw: object) -> bool:
        return True

    app = state_app(router, projects.router, tasks.router)
    app.dependency_overrides[get_checker] = lambda: allow
    app.dependency_overrides[get_authorizer] = lambda: None
    app.dependency_overrides[current_subject] = lambda: "gina"
    with TestClient(app) as client:
        # The schema applied again over the columns the first run added.
        _apply_again(state_database)

        def ids(**params: Any) -> list[str]:
            body = client.get("/projects/p1/tasks", params={"include": "details", **params}).json()
            return [d["task_id"] for d in body["details"]]

        whole = client.get("/projects/p1/tasks", params={"include": ["details", "work"]}).json()
        by_submitted = ids(sort="submitted", order="desc")
        by_sent = ids(sort="sent")
        seals = ids(label="seal")
        worked = ids(has_work=True)
        sent_this_year = ids(date="sent", since="2026-01-01T00:00:00Z")
        submitted_that_day = ids(date="submitted", since="2026-11-10T00:00:00Z", until="2026-11-11T00:00:00Z")
        listed = client.get("/projects", params={"tenant": "acme"})
        read = client.get("/projects/p1")
        draft = stored_work(client, "b-submitted")

    assert stamped == [("b-submitted", LABEL_FORMAT_VERSION), ("c-no-offset", LABEL_FORMAT_VERSION)], (
        "a draft the earlier release wrote is in this release's label format after the migration"
    )
    micro = {"num": 1, "den": 1_000_000}
    assert sorted(
        (where, shape["shape_id"], shape.get("time_start"), shape.get("time_end"), shape.get("time_base"), "t_start" in shape or "t_end" in shape)
        for where, shape in times
    ) == sorted(
        [
            # The film's drawn shapes keep their moment in microseconds; the box with no time keeps none.
            ("draft", LONG_ID, None, None, None, False),
            ("draft", "s1", 1_320_000, 1_320_000, micro, False),
            # A tag is of the whole item: format 1's zero goes.
            ("draft", "t-proposed", None, None, None, False),
            ("draft", "t-said", None, None, None, False),
            ("draft", "m-ink", None, None, None, False),
            ("prediction", "p-ink", None, None, None, False),
            ("undo", "m-ink", None, None, None, False),
            ("prediction", "p-box", 40_000, 80_000, micro, False),
            # A picture has no time.
            ("prediction", "p-picture", None, None, None, False),
            # Float32's 10,799.9599609375 s, to the microsecond: 0.001 of a frame before frame 269,999's start.
            ("undo", "s1", 10_799_959_961, 10_799_959_961, micro, False),
        ]
    ), "every shape kept in format 1 is moved: timed where it was placed in time, and with no time where format 1 wrote a zero"
    # Every mask kept as a PNG picture is its run lengths, which pycocotools decodes to every pixel the picture painted
    # (alpha not zero), wherever it was kept.
    masks = {(where, shape["shape_id"]): shape for where, shape in times if shape["shape_type"] == "mask"}
    assert {key: (m["mask_height"], m["mask_width"]) for key, m in masks.items()} == {
        ("draft", "m-ink"): (4, 6),
        ("prediction", "p-ink"): (4, 6),
        ("undo", "m-ink"): (4, 6),
    }
    for key, m in masks.items():
        decoded = coco.decode({"size": [m["mask_height"], m["mask_width"]], "counts": m["mask"]})
        assert (decoded == (ALPHA > 0)).all(), f"the {key} mask does not decode to the pixels the PNG painted"
    assert (whole["total"], whole["matched"], {k: v for k, v in whole["counts"].items() if v}) == (3, 3, {"unassigned": 1, "in_review": 2})
    assert [d.get("sent_at") for d in whole["details"]] == [None, None, None], "an item the previous release sent records no send instant"
    assert (by_submitted, by_sent, seals, worked, sent_this_year, submitted_that_day) == (
        ["b-submitted", "a-untouched", "c-no-offset"],
        ["a-untouched", "b-submitted", "c-no-offset"],
        ["b-submitted"],
        ["b-submitted"],
        [],
        ["b-submitted"],
    )
    assert {d["task_id"]: d["work"] for d in whole["details"]} == {
        "a-untouched": {"revision": 0, "tags": [], "tags_cut": False, "proposals": 0, "text": None},
        "b-submitted": {
            "revision": 1,
            "tags": [
                {"id": "t-said", "label": "seal", "detailed": True, "prediction": False, "auto_accepted": False, "proposed_by": None},
                {"id": "t-proposed", "label": "seal", "detailed": False, "prediction": True, "auto_accepted": False, "proposed_by": None},
            ],
            "tags_cut": False,
            "proposals": 1,
            "text": None,
        },
        "c-no-offset": {"revision": 2, "tags": [], "tags_cut": False, "proposals": 0, "text": None},
    }, "each draft the earlier release wrote answers its work from the column the upgrade added"
    untouched = next(d for d in whole["details"] if d["task_id"] == "a-untouched")
    assert (len(untouched["source"]["keys"]), len(untouched["source"]["where"])) == (70, 600)
    assert (listed.status_code, read.status_code) == (200, 200), (listed.text[:200], read.text[:200])
    assert [p["ontology"]["classes"][0]["colour"] for p in listed.json()["projects"]] == ["c" * 100]
    # The earlier release wrote a class that said nothing of carrying text as one that carries none.
    for held in (read.json()["project"], *whole["details"]):
        assert [(c["colour"], c["transcribe"]) for c in held["ontology"]["classes"]] == [("c" * 100, None), (None, True)]
    assert [(link["from_shape"], link["to_shape"], len(link["name"])) for link in draft["links"]] == [("s1", LONG_ID, 600)]


@pytest.mark.parametrize("state_database", ["bare"], indirect=True)
def test_the_copies_of_a_projects_classes_become_each_version_once_and_an_item_keeps_the_one_it_was_started_with(
    state_database: StateDatabase, state_settings: AnnotatorSettings, state_app: Callable[..., FastAPI]
) -> None:
    """An earlier release held the classes in every project's and every task's document. After the migration each version
    is one row; an item somebody started, released or drew on is read with the classes its copy held, and one nobody
    started with its project's, which is then changed for it without its row being written."""
    _fill_as_the_previous_release(state_database, FIXTURES / "schema_at_the_data_manager.sql")
    now = {"kind": "", "classes": [{"name": "seal"}, {"name": "ring"}], "relations": [], "allow_empty": False}
    before = {"kind": "", "classes": [{"name": "seal"}], "relations": [], "allow_empty": False}
    rows = [
        _task("i-untouched", "unassigned", project_id="p2", ontology=now),
        _task("i-untouched-too", "unassigned", project_id="p2", ontology=now),
        _task("j-claimed", "claimed", project_id="p2", ontology=before, holders=["dex~ann"], assignee="dex~ann"),
        _task("k-released", "unassigned", project_id="p2", ontology=before, holders=["dex~ann"]),
        _task("l-drawn-on", "unassigned", project_id="p2", ontology=before),
    ]
    project = {"project_id": "p2", "tenant": "acme", "warehouse": "", "slug": "kronan", "state": "labeling", "consensus_n": 1, "ontology": now}
    with _connect(state_database) as conn:
        conn.execute(
            "INSERT INTO projects (project_id, tenant, state, created_at, document) VALUES ('p2', 'acme', 'labeling', now(), %s)", (json.dumps(project),)
        )
        for task in rows:
            conn.execute(
                "INSERT INTO tasks (task_id, project_id, state, assignee, lease_expires_at, replica_of, document) VALUES (%s, 'p2', %s, %s, NULL, NULL, %s)",
                (task["task_id"], task["state"], task["assignee"], json.dumps(task)),
            )
        drawn = {"task_id": "l-drawn-on", "project_id": "p2", "author": "dex~ann", "revision": 1, "links": [], "origin": "human", "shapes": []}
        conn.execute("INSERT INTO drafts (task_id, revision, document) VALUES ('l-drawn-on', 1, %s)", (json.dumps(drawn),))
    state_database.migrate()

    async def allow(**_kw: object) -> bool:
        return True

    app = state_app(router, projects.router, tasks.router)
    app.dependency_overrides[get_checker] = lambda: allow
    app.dependency_overrides[get_authorizer] = lambda: None
    app.dependency_overrides[current_subject] = lambda: "gina"

    def classes(client: TestClient) -> dict[str, list[str]]:
        details = client.get("/projects/p2/tasks", params={"include": "details"}).json()["details"]
        return {d["task_id"]: [c["name"] for c in d["ontology"]["classes"]] for d in details}

    def untouched() -> tuple[Any, ...] | None:
        with _connect(state_database) as conn:
            return conn.execute("SELECT xmin::text, ctid::text FROM tasks WHERE task_id = 'i-untouched'").fetchone()

    with TestClient(app) as client:
        carried, written = classes(client), untouched()
        with _connect(state_database) as conn:
            versions = conn.execute("SELECT document FROM ontologies WHERE project_id = 'p2'").fetchall()
            copies = conn.execute(
                "SELECT count(*) FROM (SELECT document FROM projects UNION ALL SELECT document FROM tasks) d WHERE document ? 'ontology'"
            ).fetchone()
        changed = client.patch("/projects/p2/ontology", json={"ontology": {"classes": [{"name": "crown"}]}})
        after = classes(client)

    started = {"j-claimed": ["seal"], "k-released": ["seal"], "l-drawn-on": ["seal"]}
    assert carried == {"i-untouched": ["seal", "ring"], "i-untouched-too": ["seal", "ring"], **started}
    assert sorted(len(document["classes"]) for (document,) in versions) == [1, 2], "each version of the project's classes is stored once"
    assert copies == (0,)
    assert changed.status_code == 200, changed.text
    assert after == {"i-untouched": ["crown"], "i-untouched-too": ["crown"], **started}
    assert untouched() == written, "an item nobody started is not written when its project's classes change"


@pytest.mark.parametrize("state_database", ["bare"], indirect=True)
@pytest.mark.parametrize(
    ("where", "named"),
    [
        pytest.param("draft", "drafts {'task_id': 'b-submitted'}, shape 'm-text'", id="in-a-draft"),
        pytest.param("undo", "draft_history {'task_id': 'b-submitted', 'revision': 1}, shape 'm-text'", id="in-a-save-it-can-undo-to"),
        pytest.param("prediction", "tasks {'task_id': 'c-no-offset'}, shape 'm-text'", id="in-a-pre-annotation"),
    ],
)
def test_a_stored_mask_label_format_4_cannot_hold_stops_the_migration_naming_its_row_and_shape(where: str, named: str, state_database: StateDatabase) -> None:
    """Format 3 took any text as a mask; a pod reads a stored mask without checking it again, so one format 4 cannot
    hold stops the migration, named, and leaves the database at the revision it held."""
    _fill_as_the_previous_release(state_database, FIXTURES / "schema_at_the_data_manager.sql")
    text = {"shape_id": "m-text", "shape_type": "mask", "label": "seal", "x": 0.0, "y": 0.0, "width": 6.0, "height": 4.0, "mask": "hello"}
    table, column, shapes, key = {
        "draft": ("drafts", "document", "shapes", "task_id = 'b-submitted'"),
        "undo": ("draft_history", "undo", "restore", "task_id = 'b-submitted'"),
        "prediction": ("tasks", "document", "prediction", "task_id = 'c-no-offset'"),
    }[where]
    with _connect(state_database) as conn:
        conn.execute(
            sql.SQL("UPDATE {} SET {} = jsonb_set({}, %s, ({} -> %s) || %s::jsonb) WHERE " + key).format(  # noqa: S608 - a literal key
                sql.Identifier(table), sql.Identifier(column), sql.Identifier(column), sql.Identifier(column)
            ),
            ([shapes], shapes, json.dumps([text])),
        )

    with pytest.raises(MigrationRefused) as refused:
        state_database.migrate()

    assert named in str(refused.value), str(refused.value)
    with _connect(state_database) as conn:
        assert conn.execute("SELECT count(*) FROM drafts WHERE document ? 'format_version'").fetchone() == (0,)


@pytest.mark.parametrize("state_database", ["bare"], indirect=True)
def test_items_an_earlier_release_sent_twice_keep_every_one_with_work_lose_the_empty_ones_and_take_no_third(
    state_database: StateDatabase, state_settings: AnnotatorSettings
) -> None:
    _fill_as_the_previous_release(state_database, FIXTURES / "schema_at_the_data_manager.sql")
    # One row sent four times before a project held one item of a row: claimed, drawn on, and twice never touched.
    twice = {"kind": "chunks", "keys": ["dup/0"], "where": "lake~acme$pages"}
    with _connect(state_database) as conn:
        for task_id, state, holders in (
            ("d-held", "claimed", ["dex~ann"]),
            ("d-worked", "unassigned", []),
            ("d-empty-a", "unassigned", []),
            ("d-empty-b", "unassigned", []),
        ):
            conn.execute(
                "INSERT INTO tasks (task_id, project_id, state, assignee, lease_expires_at, replica_of, document) VALUES (%s, 'p1', %s, NULL, NULL, NULL, %s)",
                (task_id, state, json.dumps(_task(task_id, state, source=twice, holders=holders))),
            )
        # The same key in another dataset is another row: its one item stays, though it carries nothing.
        other = {**twice, "where": "lake~acme$other"}
        conn.execute(
            "INSERT INTO tasks (task_id, project_id, state, assignee, lease_expires_at, replica_of, document) VALUES ('d-other', 'p1', 'unassigned', NULL, NULL, NULL, %s)",
            (json.dumps(_task("d-other", "unassigned", source=other)),),
        )
        drawn = {"task_id": "d-worked", "project_id": "p1", "author": "dex~bo", "revision": 1, "links": [], "origin": "human", "shapes": []}
        conn.execute("INSERT INTO drafts (task_id, revision, document) VALUES ('d-worked', 1, %s)", (json.dumps(drawn),))

    state_database.migrate()

    async def send_it_again() -> list[str]:
        store = await AnnotatorStore.open(state_settings)
        try:
            # Sent by a release that names each item's table: the default search's is the one those items were read from.
            again = [
                Task.model_validate(
                    {"task_id": f"d-again-{table}", "project_id": "p1", "source": {**twice, "table": f"lake~acme$pages${table}"}, "media": {"kind": "image"}}
                )
                for table in ("pages", "replies")
            ]
            return await store.send_tasks("p1", again, default_tables=["lake~acme$pages$pages"])
        finally:
            await store.close()

    created = asyncio.run(send_it_again())
    _apply_again(state_database)

    with _connect(state_database) as conn:
        kept = conn.execute("SELECT task_id, unit_twin FROM tasks WHERE unit = 'dup/0' ORDER BY task_id").fetchall()
    assert (kept, created) == ([("d-again-replies", 0), ("d-held", 0), ("d-other", 0), ("d-worked", 1)], ["d-again-replies"])


def _apply_again(database: StateDatabase) -> None:
    """The release's migration over a database whose revision mark says it is behind: the whole schema applied again."""
    with _connect(database) as conn:
        conn.execute("DELETE FROM schema_revision")
    database.migrate()


async def _open_and_close(settings: AnnotatorSettings) -> None:
    store = await AnnotatorStore.open(settings)
    await store.close()


def _connect(database: StateDatabase) -> psycopg.Connection[tuple[Any, ...]]:
    return database.connect()


def _work_tags(database: StateDatabase) -> tuple[Any, int]:
    """The stored `work_tags` of the one draft, and the column's number (a new one each time the column is made again)."""
    with _connect(database) as conn:
        value = conn.execute("SELECT work_tags FROM drafts").fetchone()
        column = conn.execute("SELECT attnum FROM pg_attribute WHERE attrelid = 'drafts'::regclass AND attname = 'work_tags'").fetchone()
    assert value is not None and column is not None
    return value[0], int(column[0])


def _layout(database: StateDatabase) -> tuple[list[Any], list[Any], list[str]]:
    """What a convergence would change: each generated column's number, each table's storage file (a rewrite gives a new
    one) and the functions the columns may call."""
    with _connect(database) as conn:
        columns = conn.execute(
            "SELECT attrelid::regclass::text, attname, attnum FROM pg_attribute "
            "WHERE attrelid IN ('tasks'::regclass, 'drafts'::regclass) AND attgenerated = 's' AND NOT attisdropped ORDER BY 1, 2"
        ).fetchall()
        files = conn.execute("SELECT relname, relfilenode FROM pg_class WHERE relname IN ('tasks', 'drafts') ORDER BY 1").fetchall()
        functions = conn.execute("SELECT proname FROM pg_proc WHERE proname ~ '^annotator_(instant|work_tags)' ORDER BY 1").fetchall()
    return columns, files, [str(f[0]) for f in functions]


def _apply(database: StateDatabase, text: str) -> None:
    """Apply a schema's text as the migration does (`annotator.state.migrate`): as the migrator, in one transaction under
    the migration's lock."""
    states = {"project_states": ProjectState, "task_states": TaskState, "export_states": ExportState}
    schema = Template(text).substitute({name: ", ".join(f"'{value}'" for value in enum) for name, enum in states.items()})
    with _connect(database) as conn, conn.transaction():
        conn.execute(sql.SQL("SET LOCAL ROLE {}").format(sql.Identifier(database.migrator_role)))
        conn.execute("SELECT pg_advisory_xact_lock(%s)", (MIGRATION_LOCK,))
        conn.execute(schema.encode())


async def _with_a_tagged_draft(settings: AnnotatorSettings) -> None:
    """A database the current schema made, holding one draft whose tag carries words."""
    store = await AnnotatorStore.open(settings)
    await store.create_project(AnnotationProject(project_id="p1", tenant="acme", slug="vasa", state=ProjectState.LABELING))
    await store.send_tasks(
        "p1", [Task.model_validate({"task_id": "t1", "project_id": "p1", "source": {"kind": "chunks", "keys": ["t1"]}, "media": {"kind": "image"}})]
    )
    await store.fire_task("t1", event="claim", actor="ann")
    said = Shape(shape_id="said", shape_type="tag", label="seal", text="in red wax", source="human")
    await store.change_draft("t1", author="ann", change=lambda _current, _now: ([said], []), base_revision=0)
    await store.close()


SAID = {"id": "said", "label": "seal", "detailed": True, "prediction": False, "auto_accepted": False, "proposed_by": None}


@pytest.mark.asyncio
async def test_a_column_an_earlier_function_computed_is_computed_again_for_every_row_and_once_only(
    state_settings: AnnotatorSettings, state_database: StateDatabase
) -> None:
    """A row written while a generated column called an earlier function holds what that function computed; the next
    migration makes the column again from the current one, so the OLD row answers the current function, drops the
    earlier function, and a migration and a start after that find everything current and change nothing."""
    await _with_a_tagged_draft(state_settings)
    with _connect(state_database) as conn:
        # As an earlier release's migration made it, as the migrator, and marked a revision before this image's.
        conn.execute(sql.SQL("SET ROLE {}").format(sql.Identifier(state_database.migrator_role)))
        conn.execute("ALTER TABLE drafts DROP COLUMN work_tags")
        conn.execute("CREATE FUNCTION annotator_work_tags_v0(document jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT AS 'SELECT ''[]''::jsonb'")
        conn.execute("ALTER TABLE drafts ADD COLUMN work_tags jsonb GENERATED ALWAYS AS (annotator_work_tags_v0(document)) STORED")
    stale = _work_tags(state_database)

    _apply_again(state_database)
    converged, layout = _work_tags(state_database), _layout(state_database)
    state_database.migrate()
    await _open_and_close(state_settings)

    assert (stale[0], converged[0]) == ([], [SAID])
    assert not any(name == "annotator_work_tags_v0" for name in layout[2]), "the earlier function goes with the column that called it"
    assert (_work_tags(state_database), _layout(state_database)) == (converged, layout), "a start that finds everything current changes nothing"


def _reindented(text: str) -> str:
    return text.replace("\n     SELECT coalesce(jsonb_agg", "\n    SELECT coalesce(jsonb_agg")


def _crlf(text: str) -> str:
    return text.replace("\n", "\r\n")


def _spaced(text: str) -> str:
    return text.replace("THEN $$1::timestamptz END$$body$$", "THEN $$1::timestamptz END $$body$$")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "edit", [pytest.param(_reindented, id="reindented"), pytest.param(_crlf, id="crlf"), pytest.param(_spaced, id="a-space-before-the-end")]
)
async def test_a_cosmetic_edit_of_a_function_body_starts_and_changes_no_column(
    state_settings: AnnotatorSettings, state_database: StateDatabase, edit: Callable[[str], str]
) -> None:
    """A function is named by its body read with its whitespace normalised, so an edit of indentation, line endings or
    spacing keeps every name, and a start over an existing database changes no column and rewrites no table."""
    await _with_a_tagged_draft(state_settings)
    before = _layout(state_database)
    text = SCHEMA.read_text()
    assert edit(text) != text, "the edit names a line of the schema"

    _apply(state_database, edit(text))

    assert _layout(state_database) == before


@pytest.mark.asyncio
async def test_a_real_change_of_a_function_body_computes_the_old_rows_again_and_drops_the_earlier_function(
    state_settings: AnnotatorSettings, state_database: StateDatabase
) -> None:
    await _with_a_tagged_draft(state_settings)
    before = _layout(state_database)
    changed = SCHEMA.read_text().replace("'id', t ->> 'shape_id',", "'id', t ->> 'shape_id', 'seen', true,")

    _apply(state_database, changed)

    after = _layout(state_database)
    assert _work_tags(state_database)[0] == [{**SAID, "seen": True}], "the row written before the change answers the new body"
    assert [f for f in after[2] if f.startswith("annotator_work_tags")] != [f for f in before[2] if f.startswith("annotator_work_tags")]
    assert len([f for f in after[2] if f.startswith("annotator_work_tags")]) == 1, "only the function a column calls is left"
