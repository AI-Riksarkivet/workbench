# 0042. The annotator's schema is applied once a release by a migration Job (2026-12-08)

**Status:** accepted; amends ADR 0036 ("the annotator applies its own schema at start"). Source: the row WB-161 (#81),
made by the owner on 2026-12-06 from an independent design review.

## Context

Every annotator pod applied the whole of `state/schema.sql` at start, in one transaction under an advisory lock with its
timeouts off, as the role every request acts as. Each start dropped and added the state checks (an `ACCESS EXCLUSIVE`
lock and a validating scan), two images in a rolling update or a rollback rebuilt a generated column in turn, no pod
could tell a schema ahead of or behind its image, and the request role owned the tables, so a credential used for
requests could alter or drop the only copy of unpublished work (ADR 0004).

## Decision

- **A Job of the release applies the schema**, `python -m annotator.state.migrate`, as a `pre-install,pre-upgrade` hook
  (`chart/templates/annotator-migrate.yaml`). Helm runs a hook to completion before it changes the Deployment and fails
  the release when the hook fails, so a failed migration leaves the pods as they were; Argo CD runs the same hook as
  PreSync with the same effect. The workbench's model writer is ordered the same way. Ordering by an init container
  that waits for the revision (Sjöbod's catalog) would also hold the pods, but a release would then report success with
  its pods stuck waiting, where a hook's failure is the release's.
- **A role of its own owns the schema.** The migrator (`state.migratorRole`, `annotator_migrator` in development) owns
  the database and every object in it, logs in as nobody, and is issued a login by the secret store's database engine
  (`creds/migrator`) to the Job's own ServiceAccount alone; the Job ends its store token when it ends, which drops the
  login. The request role (`state.role`) owns nothing, may create nothing, and is granted reads and writes of the rows,
  the sequences' next values and a read of the revision; `TEMPORARY` on the database is the migrator's alone. The descriptor reader's `SELECT ON descriptors` is granted by
  the Job. The migrator is granted the request role `WITH INHERIT TRUE, SET FALSE` by the platform's DBA, so the Job
  can take over what an earlier image's request role made, with no step by hand; the request role holds none of the
  migrator's privileges. The Job refuses to commit while the request role could still own or create an object.
- **The schema carries a revision.** `schema_revision` holds `annotator.state.migrate.REVISION` and the digest of the
  rendered script. The Job applies the script when the database is at no revision or behind, applies nothing at the
  image's revision and digest, and refuses, changing nothing, a database ahead of its image or at its revision from
  another script (a change made without moving `REVISION`: re-applying over it would let two images take turns
  rewriting one revision). The suite pins each revision's digest, so such a change fails it before it ships. A pod
  reads the revision at start and refuses to start at any other, or at its own from another script, naming both and
  which side it is on; it issues no DDL. There are no down migrations: an image with revisions meets a schema ahead of
  it and refuses it; the image before revisions applies its schema at start as the request role, which may create
  nothing, so its pods fail at start (`must be owner`, `permission denied for schema public`). Roll forward.
- **The tool stays the idempotent script with a revision row, not Alembic.** `schema.sql` already converges a database
  from any earlier state: its generated columns and the functions they call are declared by content and rebuilt only
  when they differ. Alembic's revision chain would encode the same convergence as steps, with one more dependency and a
  second place a column's definition lives, and buys nothing a single convergent script under one revision lacks: the
  annotator's database has one writer of its schema and no branch of revisions to merge.

## Consequences

- An install's database and its base roles (the migrator owning the database, the request role, the descriptor reader)
  and the store's database role `migrator` exist before the release, as `docs/DEPLOY.md` says; the development
  fixture's provisioning makes them and gives an earlier database to the migrator on its next run.
- Restoring a database from an earlier release is a release run, not a pod restart: the Job brings it to the image's
  revision before the pods roll.
- Every change to `schema.sql` (or to the state enums it is rendered from) moves `REVISION` forward and adds its
  digest to the suite's pins.
- The order of an install, and of moving an estate onto this, is the secret store's declaration, then the platform's
  provisioning (the migrator owning the database), then the release (`docs/DEPLOY.md`). Between the provisioning and
  the release, a pod of the image before revisions that starts crash-loops on `permission denied for schema public`,
  as it applies its schema as the request role; pods already running serve on. The release follows the provisioning
  at once.
- Between the Job's commit and the roll, the pods of the release before serve beside the new schema, and a revision may
  refuse what they write rather than let them store a row the new release cannot read. Revision 7 does: its checks
  refuse a project or a task whose ontology names a `modality`. Before production no shim bridges that window; a write
  refused in it writes nothing and is made again once the new pods serve.
- The request role may take every `LOCK TABLE` mode on the tables it writes, `ACCESS EXCLUSIVE` included (measured
  2026-12-08 on PostgreSQL 17: all eight modes admitted on `tasks`), since PostgreSQL grants the modes above `ROW
  EXCLUSIVE` with `UPDATE` or `DELETE` and no privilege separates them. It is accepted: requests need both, and what a
  lock costs (requests and the Job waiting) a credential that may delete the rows already exceeds. The Job's statements
  wait at most `state.migrate.lockTimeoutSeconds` for such a lock and the run is retried.
