# 0039. An export writes the published rows to an S3 location the workbench was granted (2026-12-03)

**Status:** accepted; amended 2027-01-01 (#91: an export is written in the background, a row of its own). Source: #31 (WB-119), under the spec #16; the owner's decision that a Hugging Face–layout export
holds Lance, not Parquet; the coordinator's word on Sjöbod's object-store client seam (Sjöbod #888, XC-232), 2026-12-03.

## Context

A publish writes a project's accepted labels into the lakehouse (ADR 0038). A team that trains elsewhere wants the same
rows as a plain Lance table, or as a dataset a training script loads with `datasets.load_dataset`, on an object store
the platform runs. The workbench holds no store key (zero trust), and a plain S3 table has no catalog to answer a resend
by its `Idempotency-Key`.

## Decision

- A project names **export targets**: a kind (`lance` or `huggingface`) and an `s3://<bucket>[/<prefix>]`. A manager
  (`can_manage`) adds and removes them; a publisher (`can_publish`) exports to one once the project is frozen, and every
  item is accepted or skipped, as for a publish.
- **An export is a row of its own** (`exports`: its state, lease, holder, attempts and plan). Its door records it, answers 202
  with the record and leaves the writing to the runner that publishes are run by (ADR 0038), so a project of any size is
  exported in bounded memory and no request waits for it. The project's read carries its last five
  (`recent_exports`), and the Publish screen shows from them how many items are read, how many batches are written, the
  rows, or why it failed and what to do next. That an export started, was resumed or ended is told to everyone who has
  the project open (ADR 0040). Each step is not, since a change is asked of every one of them (ADR 0054): a Publish
  screen in front reads the project every 2 s while something is written.
- **One export at a time is written to a place.** A second to the same location in the same form is refused until the
  first ends, a resume too: two presses would otherwise make two whole copies.
- **An item that changes ends the exports of its project.** Reopening an item, giving a skipped one back or opening the
  project again fails its unfinished exports in the same transaction, and ends the way on of those that had failed, each
  saying why and to export again. Such an export is never resumed: a new one holds the project as it is then.
- The rows are the publish's (`publish.Planner` and `publish.BatchRows`, its schema and table metadata), under the export's own id and
  instant as `publish_id` and `published_at`. An export is named `<name>_<id12>`, `<name>` the project's slug reduced to
  lowercase letters, digits and hyphens (a slug is free text, and Lance parses a key as a URL and a session policy as a
  pattern). A `lance` export is `<location>/<name>_<id12>.lance`; a `huggingface` export is a folder `<location>/<name>_<id12>/` holding `data/train.lance` and a card `README.md`, written last, whose
  `configs` names the split (`data/train.lance/**`) and whose usage is the load call measured against RustFS with
  `datasets` 5.2.0 (`docs/PUBLISHED-LABELS.md` § Exports).
- **Credentials.** The annotator exchanges its projected ServiceAccount token for the store's audience
  (`sjobod-object-store`) at the store's STS (AssumeRoleWithWebIdentity) for keys that end with the session (900 s by
  default, exchanged again at half of it), narrowed by a session policy to the export's own keys. The platform's store
  provisions the bucket and a canned policy for the annotator's subject from `objectStore` in `deploy/lakehouse-client.yaml`
  (field names as Sjöbod #888 proposes them). The chart's `exports` stays off until that seam is live.
- **Refusal.** The deployment declares where it was granted (`ANNOTATOR_EXPORT_GRANTS`, the chart's `exports.grants`): a
  target outside it is refused when named and when exported to, before anything is written. The store is the
  enforcement, and its own refusal (`AccessDenied` from a write, a refused exchange) reaches the person in the same
  words: "The workbench may not write to <location>. …". The project read (`GET /projects/{id}`) carries `exports`:
  whether the deployment names a store, and the grants. The publish screen offers a target only under a grant the
  person picks (with an optional sub-prefix), and with no store it says "This deployment has no object store to export
  to" and offers no target. An export, like a publish, is taken only once every item is accepted or skipped (§5.1),
  refused before any export is recorded, and the publish screen says so instead of offering it. No message a person reads names a setting; the settings are named in this document and in
  the operator's log line.
- **A resend is judged by the table.** The batches are planned once and recorded on the export with each body's SHA-256
  (ADR 0038's batching). One run at a time holds the export under a lease on its record. Each batch is one
  commit whose transaction properties name it, so a table with every batch once is at version n + 1 by batch n, counted from
  0. Before each batch the table's latest version is read: by the batch before, and it is written; by this one, and it landed
  before its answer was had; anything else, or a batch that now encodes otherwise, and the export stops and a new export is
  the way on. A count of rows cannot tell a batch that landed twice from that batch and a next one of its size. A run fenced from its lease
  stops before its next write, and another replica's runner goes on from the table once the lease lapsed; and since two Lance appends never conflict, each write's own version is checked as it lands, and the table must stand as its
  last batch left it before the card is written and the export marked written, or the export fails saying so. A write the store takes in after that is a later version
  than the one the record names. That holds only while no write
  of the fenced run is still on its way, so a run that is shut down gives its lease back only once the write it started
  has ended; one that outlasts the shutdown keeps the lease, which lapses after the pod is gone. A call the store does
  not answer is given up after 20 s, and with Lance's own retries the export ends within about four minutes. A failed export is resumed at
  its own door, unless its table or its project is no longer as it left them.
- Only the store's `AccessDenied` reads as not granted; any other refusal names the store's code as a refusal of the
  credentials. No error text carries a key, a session token or the web-identity token (botocore's loggers stay at INFO).
- Pushing to the Hugging Face Hub is not an export the workbench makes.

## Consequences

- An export of a published project holds the publish's rows, column for column; it is not governed by the catalog and
  carries no lineage there.
- The test suite runs the pinned RustFS (`make rustfs`, `.dagger/main.go`'s `RustfsImage`) with real STS on the test
  cluster's tokens, provisioned from `objectStore` in `deploy/lakehouse-client.yaml`.
- The suite loads a Hugging Face–layout export as a training script does, in an environment of its own
  (`uv run --isolated` with `datasets`, `s3fs` and `pylance` pinned, `tests/rustfs.py`): `datasets` is not a dependency of
  the workspace.
