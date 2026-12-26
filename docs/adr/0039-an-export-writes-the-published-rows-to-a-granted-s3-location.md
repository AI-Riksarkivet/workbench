# 0039. An export writes the published rows to an S3 location the workbench was granted (2026-12-03)

**Status:** accepted. Source: #31 (WB-119), under the spec #16; the owner's decision that a Hugging Face–layout export
holds Lance, not Parquet; the coordinator's word on Sjöbod's object-store client seam (Sjöbod #888, XC-232), 2026-12-03.

## Context

A publish writes a project's accepted labels into the lakehouse (ADR 0038). A team that trains elsewhere wants the same
rows as a plain Lance table, or as a dataset a training script loads with `datasets.load_dataset`, on an object store
the platform runs. The workbench holds no store key (zero trust), and a plain S3 table has no catalog to answer a resend
by its `Idempotency-Key`.

## Decision

- A project names **export targets**: a kind (`lance` or `huggingface`) and an `s3://<bucket>[/<prefix>]`. A manager
  (`can_manage`) adds and removes them; a publisher (`can_publish`) exports to one once the project is frozen, and every
  item is accepted or skipped, as for a publish. The export runs in the request and answers the rows written and where.
- The rows are the publish's (`publish.build_plan`, its schema and table metadata), under the export's own id and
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
  words: "the workbench was not granted <location>: …". The project read (`GET /projects/{id}`) carries `exports`:
  whether the deployment names a store, and the grants. The publish screen offers a target only under a grant the
  person picks (with an optional sub-prefix), and with no store it says "This deployment has no object store to export
  to" and offers no target. An export, like a publish, is taken only once every item is accepted or skipped (§5.1),
  refused before any export is recorded, and the publish screen says so instead of offering it. No message a person reads names a setting; the settings are named in this document and in
  the operator's log line.
- **A resend is judged by the table.** The batches are planned once and recorded on the export with each body's SHA-256
  (ADR 0038's batching). One run at a time holds the export under a lease on its record. Before each batch the table's
  rows are read: the batch's start, and it is written; its end, and it landed before its answer was had; anything else,
  or a batch that now encodes otherwise, and the export stops and a new export is the way on. A run fenced from its lease
  stops before its next write; and since two Lance appends never conflict, the table must hold exactly the planned rows
  before the card is written and the export marked written, or the export fails saying so. A failed export, or one a
  run left writing whose lease lapsed, is resumed at its own door. A replica writes at most
  `ANNOTATOR_EXPORT_CONCURRENCY` exports at once.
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
