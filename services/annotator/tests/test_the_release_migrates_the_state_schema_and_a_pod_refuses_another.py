"""The annotator's schema is applied once a release, by its migration Job, and a pod only checks the revision it holds.

On the real PostgreSQL fixture, with the roles the platform makes (`tests.postgres.StateDatabase`: the request role the
pods act as, the migrator that owns the database): the Job (`annotator.state.migrate.migrate`) brings a fresh database,
and one the image before revisions made (`fixtures/schema_before_revisions.sql`, applied as the request role, as that
image applied it at every start), to this image's revision and its pinned digest, after which a pod starts and serves; a
pod, and the Job, refuse a schema at any other revision, or at this one from another script, say which side it is on and
change nothing; and a pod's start, and its restart, issue no DDL.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import Callable
from pathlib import Path
from string import Template

import psycopg
import pytest
from psycopg import sql

from annotator.core.config import AnnotatorSettings
from annotator.projects.models import AnnotationProject, ProjectState, TaskState
from annotator.state import migrate as migrate_module
from annotator.state.migrate import REVISION, SchemaAhead, SchemaBehind, SchemaForeign, SchemaMismatch, image_revision
from annotator.state.store import AnnotatorStore
from tests.postgres import StateDatabase


BEFORE_REVISIONS = Path(__file__).parent / "fixtures" / "schema_before_revisions.sql"

#: The digest of each revision's rendered script. A change to `schema.sql`, or to the enums it is rendered from, that
#: leaves REVISION where it is fails here: it would reach a database at that revision as another script, which the Job
#: and every pod refuse. A change moves REVISION and adds its digest.
DIGESTS = {
    1: "6405e37040a06ca4",
    2: "65e64c9f5c1c3662",
    3: "2b50c85873b5ef9b",
    4: "d8310ea5877a8f70",
    5: "794f37eaad5ba0f2",
    6: "59594b899e18b6bf",
    7: "3b6677d339c3934c",
    8: "86c9dee4d8276e51",
    9: "89df244ff2feb344",
    10: "3d06d0362ec85dce",
    11: "ed57e847e86ac1b2",
}


def _as_the_image_before_revisions_left_it(database: StateDatabase) -> None:
    """A database as the image before revisions left it: owned by the request role, which applied the schema at every
    start and wrote a project; then the platform's provisioning, converged on its next run, makes the migrator its owner."""
    schema = Template(BEFORE_REVISIONS.read_text()).substitute(
        project_states=", ".join(f"'{s}'" for s in ProjectState), task_states=", ".join(f"'{s}'" for s in TaskState)
    )
    project = AnnotationProject(project_id="p0", tenant="acme", slug="vasa", state=ProjectState.LABELING).model_dump(mode="json")
    with database.connect() as conn:
        conn.execute(sql.SQL("ALTER DATABASE {} OWNER TO {}").format(sql.Identifier(database.database), sql.Identifier(database.request_role)))
    with database.connect() as conn:
        conn.execute(sql.SQL("SET ROLE {}").format(sql.Identifier(database.request_role)))
        conn.execute(schema.encode())
        conn.execute(
            "INSERT INTO projects (project_id, tenant, state, created_at, document) VALUES ('p0', 'acme', 'labeling', now(), %s)", (json.dumps(project),)
        )
        conn.execute("RESET ROLE")
        conn.execute(sql.SQL("ALTER DATABASE {} OWNER TO {}").format(sql.Identifier(database.database), sql.Identifier(database.migrator_role)))


async def _serve(settings: AnnotatorSettings) -> list[str]:
    """A pod's start, a project written, and the projects it lists."""
    store = await AnnotatorStore.open(settings)
    try:
        await store.create_project(AnnotationProject(project_id="p1", tenant="acme", slug="letters"))
        return sorted(p.project_id for p in await store.list_projects(tenant="acme"))
    finally:
        await store.close()


@pytest.mark.parametrize("state_database", ["bare"], indirect=True)
@pytest.mark.parametrize("before", ["fresh", "the-image-before-revisions"])
def test_the_job_brings_a_database_to_the_images_revision_and_a_pod_then_starts_and_serves(
    before: str, state_database: StateDatabase, state_settings: AnnotatorSettings
) -> None:
    if before == "the-image-before-revisions":
        _as_the_image_before_revisions_left_it(state_database)

    state_database.migrate()
    held = _held(state_database)
    listed = asyncio.run(_serve(state_settings))

    assert (held[:2] if held else None, listed) == (
        (REVISION, DIGESTS[REVISION]),
        ["p0", "p1"] if before == "the-image-before-revisions" else ["p1"],
    )


def _held(database: StateDatabase) -> tuple[object, ...] | None:
    """The revision row the database holds, with when it was written; ``None`` when it holds no revision table."""
    with database.connect() as conn:
        if conn.execute("SELECT to_regclass('schema_revision') IS NULL").fetchone() == (True,):
            return None
        return conn.execute("SELECT revision, digest, applied_at FROM schema_revision").fetchone()


ANOTHER_SCRIPT = "\n-- a change to the schema made without moving REVISION\n"


def _ahead(database: StateDatabase, monkeypatch: pytest.MonkeyPatch) -> None:
    """A newer release's Job moved the database past this image's revision."""
    with database.connect() as conn:
        conn.execute("UPDATE schema_revision SET revision = revision + 1")


def _from_another_script(database: StateDatabase, monkeypatch: pytest.MonkeyPatch) -> None:
    """Another image's Job, whose script differs from this image's at the same revision, migrated the database."""
    script = migrate_module.rendered() + ANOTHER_SCRIPT
    with monkeypatch.context() as other_image:
        other_image.setattr(migrate_module, "rendered", lambda: script)
        database.migrate()


def _foreign_digest() -> str:
    return migrate_module.digest(migrate_module.rendered() + ANOTHER_SCRIPT)


_AHEAD = (
    "migrated",
    _ahead,
    SchemaAhead,
    f"the annotator's database schema is at revision {REVISION + 1}, ahead of this image's {REVISION}: "
    "a newer release migrated it; run a release at least as new",
)
_NEVER_MIGRATED = (
    "bare",
    None,
    SchemaBehind,
    f"the annotator's database schema is at no revision and this image needs revision {REVISION}: "
    "the release's migration Job (python -m annotator.state.migrate) has not applied it",
)
_ANOTHER_SCRIPT = (
    "bare",
    _from_another_script,
    SchemaForeign,
    f"the annotator's database schema is at revision {REVISION} as this image's, but from another script "
    f"(digest {{foreign}}; this image's {image_revision().digest}): an image changed the schema without moving its "
    "revision; release one that moves it past both",
)


# The Job migrates a database at no revision, so it has no refusal there; at every other mismatch it refuses as a pod
# does, before it changes anything.
@pytest.mark.parametrize(
    ("side", "state_database", "marked", "refused", "says"),
    [
        pytest.param("pod", *_AHEAD, id="pod-ahead"),
        pytest.param("job", *_AHEAD, id="job-ahead"),
        pytest.param("pod", *_NEVER_MIGRATED, id="pod-never-migrated"),
        pytest.param("pod", *_ANOTHER_SCRIPT, id="pod-another-script"),
        pytest.param("job", *_ANOTHER_SCRIPT, id="job-another-script"),
    ],
    indirect=["state_database"],
)
def test_a_pod_and_the_job_refuse_a_schema_at_another_revision_say_which_and_change_nothing(
    side: str,
    state_database: StateDatabase,
    state_settings: AnnotatorSettings,
    monkeypatch: pytest.MonkeyPatch,
    marked: Callable[[StateDatabase, pytest.MonkeyPatch], None] | None,
    refused: type[SchemaMismatch],
    says: str,
) -> None:
    if marked is not None:
        marked(state_database, monkeypatch)
    before = _held(state_database)

    with pytest.raises(SchemaMismatch) as refusal:
        if side == "pod":
            asyncio.run(_serve(state_settings))
        else:
            state_database.migrate()

    assert (type(refusal.value), str(refusal.value), _held(state_database)) == (refused, says.format(foreign=_foreign_digest()), before)


def test_a_pods_start_and_restart_issue_no_ddl(state_database: StateDatabase, state_settings: AnnotatorSettings) -> None:
    """Every DDL statement in the database is recorded by an event trigger the superuser installs (it fires for GRANT
    and REVOKE too), across a pod's start, its serving, and its restart."""
    with state_database.connect() as conn:
        conn.execute("CREATE TABLE ddl_seen (tag text NOT NULL)")
        conn.execute(
            "CREATE FUNCTION record_ddl() RETURNS event_trigger LANGUAGE plpgsql SECURITY DEFINER AS $$BEGIN INSERT INTO public.ddl_seen VALUES (tg_tag); END$$"
        )
        conn.execute("CREATE EVENT TRIGGER every_ddl ON ddl_command_start EXECUTE FUNCTION record_ddl()")

    first = asyncio.run(_serve(state_settings))
    asyncio.run(_restart(state_settings))
    with state_database.connect() as conn:
        seen = conn.execute("SELECT tag FROM ddl_seen").fetchall()

    assert (first, seen) == (["p1"], [])


async def _restart(settings: AnnotatorSettings) -> None:
    store = await AnnotatorStore.open(settings)
    await store.close()


@pytest.mark.parametrize("change", ["UPDATE ontologies SET document = '{}'", "DELETE FROM ontologies"])
def test_a_pod_may_write_a_version_of_a_projects_classes_and_never_change_one(
    change: str, state_database: StateDatabase, state_settings: AnnotatorSettings
) -> None:
    asyncio.run(_serve(state_settings))

    with state_database.connect() as conn:
        conn.execute(sql.SQL("SET ROLE {}").format(sql.Identifier(state_database.request_role)))
        written = conn.execute("SELECT project_id FROM ontologies").fetchall()
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute(change.encode())

    assert written == [("p1",)]
