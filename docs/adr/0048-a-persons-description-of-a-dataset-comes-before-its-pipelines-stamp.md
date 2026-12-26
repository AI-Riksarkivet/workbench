# 0048. A person's description of a dataset comes before its pipeline's stamp (2026-12-20)

**Status:** accepted, built (#143); amends 0014. Source: the owner, 2026-12-20, in the grilling of the workbench's
shell after the DataProbe review ("Yes i think so", to overriding a pipeline's description in the Schema panel, and
"okey" to the order below).

## Context

A dataset's descriptor is, in this order, the deployment's file (`WORKBENCH_DESCRIPTOR_DIR`), the stamp its pipeline
wrote on its tables, or the one a person set (ADR 0014). So a person may describe a dataset only where nothing else
does, and a stamp that is wrong (a role on the wrong column, a table that should not be the items) is wrong for every
reader until the pipeline runs again. The workbench cannot fix it: it writes nothing to a source.

The Schema panel shows each role on its table and column, which is where a wrong one is seen.

## Decision

- **The order becomes: the deployment's file, a person's description, the pipeline's stamp.** Only the last two
  change places.
- **A person's description is the workbench's own record**, in the annotator's PostgreSQL where such descriptions are
  already kept. Nothing is written to the source, and the stamp stays on its tables. Clearing the person's description
  brings the stamp back.
- **Who may override is who may describe** (`docs/DEPLOY.md` § Who may describe a dataset): no new right.
- **The Schema panel says which one applies**, by whom it was set, and that it overrides the pipeline's where it does.
- **The deployment's file stays first.** It is how whoever installs the workbench corrects a description nobody else
  can clear, and it is in git with the installation.

## Considered

- **Keep the stamp first.** A wrong stamp then needs a pipeline run, by people who may not be the ones who see the
  error, for a fix that writes nothing.
- **Let a person's description come first of all.** The installation's file would stop being a way out of a
  description its setter can no longer clear.

## Consequences

- A stamped dataset may read by a person's description, so "stamped" no longer says which descriptor applies; the
  reads that name the descriptor's origin say which of the three it is.
- A pipeline that corrects its stamp does not take effect on a dataset a person has overridden until the override is
  cleared; the Schema panel says when the stamp and the override differ, and in which roles, and when the pipeline has
  stamped another description since: the record keeps a digest of the stamp it was set over, so a table merely written
  since is not said to be a new stamp.
- An override starts from the stamp's own answers, and what the form has no role for (a semantic search, an atlas's
  colours, a second search) is carried over from the stamp, so correcting one role loses none of the rest.
- A person who describes the dataset again starts from the description in place, theirs or the stamp, each role as it is
  named there though the tables lost it. What they leave untouched stays in the record as it was named, so a lost part
  comes back by itself when the tables hold it again; only the answers they gave are judged. A role they never touched
  therefore does not follow a newer stamp, whose own values come with clearing the description; what the form has no role
  for still comes from the newest stamp.
