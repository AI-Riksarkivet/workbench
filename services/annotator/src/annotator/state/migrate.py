"""``python -m annotator.state.migrate``: the annotator's database schema, applied once a release by its migration Job.

THE SCHEMA IS THE MIGRATOR'S, AND A POD CHANGES NONE OF IT. The release's Job (`chart/templates/annotator-migrate.yaml`,
a hook that runs before the Deployment rolls) logs in as the migrator, a base role of its own that owns the schema, on
a login the secret store issues it for this run, and in ONE transaction behind an advisory lock:

1. refuses a database at a revision past this image's (a newer release migrated it), or at its revision from another
   script (an image changed the script without moving the revision), changing nothing;
2. moves to the migrator every object the request role (the role the pods' sessions act as) owns, as a database an
   image before revisions left it (its tables were made by the request role);
3. applies `schema.sql` when the database is at no revision or behind this image's, and writes the revision it now
   holds; at this image's revision and digest it applies nothing. Before the script, the one step SQL cannot take: the
   brush masks label format 3 stored as PNG pictures become run lengths (`annotator.state.png_masks`);
4. grants the request role reads and writes of the rows (the DPoP proofs' excepted), the revision a read, the descriptor
   reader its one read, and each proof recorder its insert, delete and read of an expiry, taking from every other role
   what it held of the proofs;
5. refuses to commit while the request role still holds DDL: owns an object, or may create one in the database, its
   schema, or as a temporary table (which the database's owner and its grants, the platform's to set, decide).

A failure rolls the whole run back, so a database is at one revision or the next and never between. There are no down
migrations: an image with revisions meets a schema ahead of it and its pods refuse it, naming both; an image from before
revisions (the only older one) applies its schema at start as the request role, which owns nothing and may create
nothing, so its pods fail at start on `must be owner` or `permission denied for schema public`. Roll forward.

`schema.sql` is written to be re-run from any earlier state, so a revision names the script that brings a database to
it, not a step from the one before: :data:`REVISION` moves forward with every change to the script. The digest of the
rendered script it is stored with makes a change made without moving it refused by the Job and by every pod, and the
suite pins each revision's digest, so such a change fails the suite before it ships.

A pod reads the revision once at start (:func:`require_schema`) and refuses to start at any other than its image's,
naming both; it issues no DDL.
"""

from __future__ import annotations

import hashlib
import logging
import sys
from collections.abc import Generator
from contextlib import contextmanager
from importlib import resources
from string import Template
from typing import Any, Final

import psycopg
from psycopg import sql
from pydantic import BaseModel, ConfigDict

from annotator.core.config import MigrateSettings
from annotator.projects.models import ExportState, ProjectState, TaskState
from workbench.governed.secret_store import IssuedLogins, SecretStore, SecretStoreError, StoreLogin


logger = logging.getLogger(__name__)

#: The revision of the annotator's schema this image applies and its pods require. Move it forward with every change
#: to `schema.sql` or to what the script is rendered from (the state enums).
REVISION: Final = 11

#: The advisory lock a migration run takes first, so two runs at once apply the schema one after the other: any
#: constant no other lock in this database uses.
MIGRATION_LOCK: Final = 0x616E6E6F74617465

#: What the migration's session reports to the server, apart from the pods' own.
_APPLICATION_NAME: Final = "annotator-migrate"

#: Every object in the schema the request role owns, as the statement that gives it to the current role. A sequence a
#: table's column owns goes with its table, and an index with the table it indexes.
_ADOPT: Final = """
SELECT format('ALTER %%s %%s OWNER TO CURRENT_ROLE', kind, name) FROM (
    SELECT CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END AS kind,
           c.oid::regclass::text AS name, 0 AS place
    FROM pg_class c
    WHERE c.relnamespace = current_schema()::regnamespace AND c.relowner = %(role)s::regrole AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
      AND NOT EXISTS (
          SELECT 1 FROM pg_depend d
          WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
      )
    UNION ALL
    SELECT CASE p.prokind WHEN 'p' THEN 'PROCEDURE' WHEN 'a' THEN 'AGGREGATE' ELSE 'FUNCTION' END, p.oid::regprocedure::text, 1
    FROM pg_proc p
    WHERE p.pronamespace = current_schema()::regnamespace AND p.proowner = %(role)s::regrole
) owned ORDER BY place, name
"""

#: What the request role still owns or may create in this database, each named (an index or a TOAST table goes with
#: its table): empty once it holds no DDL.
_DDL_HELD: Final = """
SELECT format('owns %%s', c.oid::regclass) FROM pg_class c WHERE c.relowner = %(role)s::regrole
    AND c.relkind NOT IN ('i', 'I', 't') AND c.relnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
UNION ALL SELECT format('owns function %%s', p.oid::regprocedure) FROM pg_proc p WHERE p.proowner = %(role)s::regrole
UNION ALL SELECT format('owns type %%s', t.oid::regtype) FROM pg_type t WHERE t.typowner = %(role)s::regrole AND t.typrelid = 0
    AND t.typnamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
UNION ALL SELECT format('owns schema %%I', n.nspname) FROM pg_namespace n WHERE n.nspowner = %(role)s::regrole
UNION ALL SELECT format('may create schemas in database %%I', current_database()) WHERE has_database_privilege(%(role)s, current_database(), 'CREATE')
UNION ALL SELECT format('may create temporary tables in database %%I', current_database())
    WHERE has_database_privilege(%(role)s, current_database(), 'TEMPORARY')
UNION ALL SELECT format('may create objects in schema %%I', n.nspname) FROM pg_namespace n
    WHERE n.nspname = current_schema() AND has_schema_privilege(%(role)s, n.oid, 'CREATE')
"""


class SchemaMismatch(RuntimeError):
    """The database's schema is not the one this image was built for."""


class SchemaAhead(SchemaMismatch):
    """The database's schema is at a revision past this image's: a newer release migrated it."""


class SchemaBehind(SchemaMismatch):
    """The database's schema is at no revision, or at one before this image's."""


class SchemaForeign(SchemaMismatch):
    """The database's schema is at this image's revision from another script: an image changed `schema.sql` without
    moving :data:`REVISION`, and neither it nor this image may apply over the other's."""


class MigrationRefused(RuntimeError):
    """The migration could not leave the database as the release declares it, and committed nothing."""


class HeldRevision(BaseModel):
    """The revision a database's schema is at, and the digest of the script that brought it there: none before the
    first migration."""

    model_config = ConfigDict(frozen=True)

    revision: int | None = None
    digest: str | None = None


def rendered() -> str:
    """`schema.sql` as this image applies it: its state checks filled from the enums the models use."""

    def listed(values: type[ProjectState] | type[TaskState] | type[ExportState]) -> str:
        return ", ".join(f"'{value}'" for value in values)

    template = Template(resources.files("annotator.state").joinpath("schema.sql").read_text())
    return template.substitute(project_states=listed(ProjectState), task_states=listed(TaskState), export_states=listed(ExportState))


def digest(script: str) -> str:
    """The digest a revision is stored with: the first 16 hex of the SHA-256 of the rendered script."""
    return hashlib.sha256(script.encode()).hexdigest()[:16]


def image_revision() -> HeldRevision:
    """The revision this image applies, and the digest of its script."""
    return HeldRevision(revision=REVISION, digest=digest(rendered()))


def mismatch(held: HeldRevision, image: HeldRevision) -> SchemaMismatch | None:
    """What refuses a schema at ``held`` for an image at ``image``, saying which side it is on; ``None`` when they agree."""
    assert image.revision is not None, "an image has a revision"
    if held == image:
        return None
    if held.revision is None:
        return SchemaBehind(
            f"the annotator's database schema is at no revision and this image needs revision {image.revision}: "
            "the release's migration Job (python -m annotator.state.migrate) has not applied it"
        )
    if held.revision > image.revision:
        return SchemaAhead(
            f"the annotator's database schema is at revision {held.revision}, ahead of this image's {image.revision}: "
            "a newer release migrated it; run a release at least as new"
        )
    if held.revision < image.revision:
        return SchemaBehind(
            f"the annotator's database schema is at revision {held.revision}, behind this image's {image.revision}: "
            "the release's migration Job has not applied it"
        )
    return SchemaForeign(
        f"the annotator's database schema is at revision {held.revision} as this image's, but from another script "
        f"(digest {held.digest}; this image's {image.digest}): an image changed the schema without moving its revision; "
        "release one that moves it past both"
    )


_HELD_EXISTS: Final = "SELECT to_regclass('schema_revision') IS NOT NULL"
_HELD: Final = "SELECT revision, digest FROM schema_revision"


def _held(row: tuple[Any, ...] | None) -> HeldRevision:
    return HeldRevision() if row is None else HeldRevision(revision=int(row[0]), digest=str(row[1]))


async def require_schema(conn: psycopg.AsyncConnection[Any]) -> None:
    """Return when the database holds this image's revision; a pod's start, which reads and changes nothing.

    Raises:
        SchemaMismatch: The schema is behind this image's revision, or ahead of it, as its message says.
    """
    exists = await (await conn.execute(_HELD_EXISTS)).fetchone()
    held = _held(await (await conn.execute(_HELD)).fetchone()) if exists is not None and exists[0] else HeldRevision()
    if (refused := mismatch(held, image_revision())) is not None:
        raise refused


@contextmanager
def _session(settings: MigrateSettings) -> Generator[psycopg.Connection[Any]]:
    """The migration's one session, as the migrator: on a login the secret store issues this run, which ends with the
    run (its store token revoked, and with it every lease issued under it, so the store drops the login), or as the
    loopback role ``state_user`` names."""
    store = None if settings.state_logins is None else SecretStore(_store_login(settings))
    try:
        if store is None or settings.state_logins is None:
            credential: dict[str, Any] = {"user": settings.state_user}
        else:
            try:
                issued = IssuedLogins(store, settings.state_logins, connection_lifetime=0).current()
            except SecretStoreError as exc:
                raise psycopg.OperationalError(f"no database login: {exc}") from exc
            credential = {"user": issued.username, "password": issued.password.get_secret_value()}
        kwargs: dict[str, Any] = {
            "host": settings.state_host,
            "port": settings.state_port,
            "dbname": settings.state_database,
            **credential,
            "sslmode": settings.state_sslmode,
            "application_name": _APPLICATION_NAME,
            "connect_timeout": 10,
            # A change that computes a generated column again for every row takes as long as it takes, within the Job's
            # deadline; the wait for a request's lock is bounded once the advisory lock is held (`lock_timeout_seconds`).
            "options": "-c TimeZone=UTC -c statement_timeout=0" + ("" if settings.state_role is None else f" -c role={settings.state_role}"),
        }
        if settings.state_ca_file is not None:
            kwargs["sslrootcert"] = str(settings.state_ca_file)
        with psycopg.connect(**kwargs) as conn:
            yield conn
    finally:
        if store is not None:
            _end_login(store)


def _store_login(settings: MigrateSettings) -> StoreLogin:
    if (login := settings.store_login()) is None:
        raise psycopg.OperationalError("ANNOTATOR_STATE_LOGINS names logins the secret store issues, and no store is named: WORKBENCH_SECRET_STORE_ADDR")
    return login


def _end_login(store: SecretStore) -> None:
    """End the run's store token, and every lease issued under it: the database login is dropped now, not at its lease's
    end. A store that does not answer leaves the login to its lease, which the run does not wait for."""
    try:
        store.write("auth/token/revoke-self", {})
    except SecretStoreError:
        logger.warning("the secret store did not end the migration's login: it ends with its lease", exc_info=True)
    finally:
        store.close()


def migrate(settings: MigrateSettings) -> HeldRevision:
    """Bring the database to this image's revision as the migrator, in one transaction behind the advisory lock, and
    return the revision it holds after.

    Raises:
        SchemaAhead: The database is at a revision past this image's; nothing was changed.
        SchemaForeign: The database is at this image's revision from another script; nothing was changed.
        MigrationRefused: The descriptor reader or a proof recorder does not exist, a stored mask is not a picture the
            move to label format 4 reads, or the request role would still hold DDL; nothing was changed.
        psycopg.Error: The database could not be reached, refused the login (the secret store issued none), or refused a
            statement; nothing was changed.
    """
    image = image_revision()
    script = rendered()
    request = settings.request_role
    with _session(settings) as conn, conn.transaction():
        conn.execute("SELECT pg_advisory_xact_lock(%s)", (MIGRATION_LOCK,))
        conn.execute("SELECT set_config('lock_timeout', %s, true)", (f"{round(settings.lock_timeout_seconds * 1000)}ms",))
        if conn.execute("SELECT to_regrole(%s)", (request,)).fetchone() == (None,):
            raise MigrationRefused(f"the request role {request} does not exist: the platform makes it with the database (docs/DEPLOY.md)")
        exists = conn.execute(_HELD_EXISTS).fetchone()
        held = _held(conn.execute(_HELD).fetchone()) if exists is not None and exists[0] else HeldRevision()
        if isinstance(refused := mismatch(held, image), SchemaAhead | SchemaForeign):
            raise refused
        for (statement,) in conn.execute(_ADOPT, {"role": request}).fetchall():
            conn.execute(str(statement).encode())
        if held != image:
            conn.execute("SELECT set_config('annotator.default_dataset', %s, true)", (settings.default_dataset or "",))
            # Label format 3's PNG masks become run lengths, and every stored mask is held to format 4, before the script
            # names format 4 on every draft: SQL cannot decode a PNG (`annotator.state.png_masks`). Imported here, so only
            # the Job loads Pillow: a serving pod imports this module for its revision check.
            from annotator.state import png_masks  # noqa: PLC0415

            try:
                png_masks.convert(conn)
            except png_masks.UnreadableMask as exc:
                raise MigrationRefused(f"a stored mask cannot be moved to label format 4: {exc}") from exc
            conn.execute(script.encode())
            conn.execute(
                "INSERT INTO schema_revision (revision, digest, applied_at) VALUES (%s, %s, now())"
                " ON CONFLICT (one) DO UPDATE SET revision = excluded.revision, digest = excluded.digest, applied_at = excluded.applied_at",
                (image.revision, image.digest),
            )
        _grant(conn, request, settings.descriptor_reader)
        _grant_proofs(conn, settings.proof_recorders)
        if held_ddl := [str(row[0]) for row in conn.execute(_DDL_HELD, {"role": request}).fetchall()]:
            raise MigrationRefused(
                f"the request role {request} would still hold DDL: {'; '.join(held_ddl)}. The database and its schema must be owned "
                "by the migrator role, and the request role granted no CREATE on them (docs/DEPLOY.md)"
            )
    return image


def _grant(conn: psycopg.Connection[Any], request: str, reader: str | None) -> None:
    """Grant the request role what requests do (the rows' reads and writes, the sequences' next values, the revision's
    read) and nothing more, and the descriptor reader its one read."""
    role = sql.Identifier(request)
    conn.execute(sql.SQL("REVOKE ALL ON ALL TABLES IN SCHEMA public FROM {}").format(role))
    conn.execute(sql.SQL("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO {}").format(role))
    conn.execute(sql.SQL("REVOKE INSERT, UPDATE, DELETE ON schema_revision FROM {}").format(role))
    conn.execute(sql.SQL("REVOKE ALL ON dpop_proofs FROM {}").format(role))
    # A version of a project's classes is written once: what is labeled by it is judged by what it said then.
    conn.execute(sql.SQL("REVOKE UPDATE, DELETE ON ontologies FROM {}").format(role))
    conn.execute(sql.SQL("REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM {}").format(role))
    conn.execute(sql.SQL("GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO {}").format(role))
    if reader is None:
        return
    if conn.execute("SELECT to_regrole(%s)", (reader,)).fetchone() == (None,):
        raise MigrationRefused(
            f"the descriptor reader {reader} does not exist: the platform makes it with the database (docs/DEPLOY.md), "
            "and the viewer and search read the descriptors people set as it"
        )
    conn.execute(sql.SQL("GRANT SELECT ON descriptors TO {}").format(sql.Identifier(reader)))


#: Every role other than the table's owner that holds a privilege on the proofs' table or one of its columns.
_PROOF_GRANTEES: Final = """
SELECT DISTINCT a.grantee::regrole::text FROM pg_class c, aclexplode(c.relacl) a
    WHERE c.oid = 'dpop_proofs'::regclass AND a.grantee <> c.relowner AND a.grantee <> 0
UNION SELECT DISTINCT a.grantee::regrole::text FROM pg_attribute t, aclexplode(t.attacl) a
    WHERE t.attrelid = 'dpop_proofs'::regclass AND a.grantee <> 0
"""


def _grant_proofs(conn: psycopg.Connection[Any], recorders: list[str]) -> None:
    """Grant each proof recorder what recording a proof's first use and sweeping the expired ones take (INSERT, DELETE,
    and SELECT of `expires_at`, which the sweep's condition reads) and nothing more, and take from every other role what
    it held of the table, so a recorder the release no longer names records nothing."""
    for role in recorders:
        if conn.execute("SELECT to_regrole(%s)", (role,)).fetchone() == (None,):
            raise MigrationRefused(
                f"the proof recorder {role} does not exist: the platform makes it with the database (docs/DEPLOY.md), and a service records "
                "the DPoP proofs it accepts as it"
            )
    for (held,) in conn.execute(_PROOF_GRANTEES).fetchall():
        # A table's privileges revoked take its columns' with them.
        conn.execute(sql.SQL("REVOKE ALL ON dpop_proofs FROM {}").format(sql.Identifier(str(held))))
    for role in recorders:
        conn.execute(sql.SQL("GRANT INSERT, DELETE, SELECT (expires_at) ON dpop_proofs TO {}").format(sql.Identifier(role)))


def main() -> int:
    """The Job's entrypoint: migrate, and say the revision on one line; a refusal says why on one line and exits 1, and
    the Job runs it again."""
    logging.basicConfig(level=logging.INFO, stream=sys.stderr)
    try:
        held = migrate(MigrateSettings())
    except (SchemaMismatch, MigrationRefused) as refused:
        sys.stderr.write(f"{refused}\n")
        return 1
    except (psycopg.Error, OSError) as failed:
        sys.stderr.write(f"the annotator's database refused the migration: {' '.join(str(failed).split())}\n")
        return 1
    sys.stdout.write(f"the annotator's database schema is at revision {held.revision} (digest {held.digest})\n")
    return 0


if __name__ == "__main__":  # pragma: no cover - the Job's entrypoint
    raise SystemExit(main())
