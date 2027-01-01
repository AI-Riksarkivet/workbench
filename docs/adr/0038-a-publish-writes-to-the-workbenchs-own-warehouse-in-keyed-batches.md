# 0038. A publish writes to the workbench's own warehouse, a new table each time, in keyed batches (2026-11-30)

**Status:** accepted; amended by ADR 0044 (who declares the warehouse and the grant) and on 2027-01-01 (#91: how a publish
reads its project, and when a run is given up). Source: the owner, 2026-11-30,
through the question tool, on #28 (WB-116): "Own 'annotations' warehouse", "New table per publish", "Batch it now"; one
namespace per organisation, the coordinator's review of the row, 2026-11-30.

## Context

A publish wrote one table into a namespace of the project's own warehouse, as the workbench's service identity, which
each project's administrator had to grant `writer` there by hand at the lakehouse's doors. Its rows went in one Arrow
body, which the catalog refuses past 256 MiB, and a write whose answer was lost could only be read back, not resent.
The lakehouse's keyed write doors (`Idempotency-Key`, `docs/sjobod/catalog-openapi.json`) answer a resend of the same
bytes under a key with the first answer and refuse another body under it.

## Decision

- Every publish lands in one warehouse of the workbench's own (`ANNOTATOR_PUBLISH_WAREHOUSE`, default `annotations`),
  declared with the lakehouse's warehouses; the workbench's values grant its service identity `writer` there and
  nowhere else (`deploy/lakehouse-client.yaml`). Each organisation's publishes land in its own namespace,
  `annotations$<organisation>`, which the publish creates, so a reader granted one organisation's namespace reads no
  other's labels (coordinator's review, 2026-11-30). A project no longer names a warehouse, and a publish no longer
  names a namespace.
- Who reads an organisation's labels is granted `reader` on its namespace at the catalog's access door
  (`POST /management/v1/namespace/annotations$<organisation>/access/grant`, by someone holding `can_grant_reader` there),
  the lakehouse's way to give a person a role; people cannot be declared in values.
- Each publish is a new table, named by the project slug and the publish id in its organisation's namespace.
- A publish is cut into batches of at most `ANNOTATOR_PUBLISH_BATCH_BYTES` of Arrow body (16 MiB, and no more, which is what
  a run's memory is set aside for), planned
  once, when it first runs, and recorded with each batch's rows: every later run sends those batches, whatever the
  budget is then. The plan is made by reading the project's items in task-id order, about 4 MiB of them at a time
  (`annotator.projects.parts`), and keeps of each batch only where it starts (an item, and a row of it), with the table's
  metadata and the run's inputs. A batch is then built from its own items alone, read again from where it starts, sent and
  let go, so what a run holds follows neither the project's size nor its items', and a later run reads nothing before its
  first unwritten batch. Each read is a transaction of its own, and none is open while the lakehouse is waited for; the
  rows are parsed and built off the event loop. The table's create carries the first, an insert each further one. Each write carries
  `Idempotency-Key = uuid5(publish id, step)`. A batch is recorded in the annotator's Postgres with the SHA-256 of its
  body and the instant before it is first sent, and with its version once answered, so a run cut short resumes at the
  first batch not answered, and resends it only with the bytes first sent.
- A write answered 409 code 14 (an earlier request under its key not finished) is sent again under its key after
  bounded waits, 1,275 s in all, which outlast the 15 minutes after which Sjöbod takes over what a request cut short left;
  the project says meanwhile what it waits for. The same code also says that an outcome cannot be known, so after the last
  wait the lakehouse is read: a namespace that exists or a batch the table holds is gone on from, and any other fails the
  publish in the lakehouse's own words, with both ways on (publish again later, or abandon).
- A batch first sent longer ago than the lakehouse keeps a key (`ANNOTATOR_LAKEHOUSE_KEY_LIFETIME_SECONDS`, Sjöbod's
  86,400 s default) less an hour is not resent on its key's word: the table is read, and holds either the rows before the
  batch (it is sent) or after it (it is recorded).
- A publish that cannot be resumed (its batches would be sent otherwise, its target moved, its rows changed) is
  abandoned by a person who may publish (`abandon_publish`, from `publish_failed` back to `frozen`): its partial table
  stays where it is, named on the project, and the next publish takes a new token and a new table.
- The project stands still while it is published. An item reopened after a publish failed changes what the project says:
  with nothing sent yet the publish is planned again, and with any batch sent it does not go on, saying to abandon it.
- A publish and an export are run by one background runner (`annotator.projects.runner`), whose queue is the annotator's
  Postgres. Each replica drives at most `ANNOTATOR_RUN_CONCURRENCY` runs of either kind (2), and its memory budget reserves
  192 MiB for each. A run claimed three times with no batch written between has failed, and says so; a person may start it
  again. A replica that shuts down gives its runs back, which counts for nothing.
- Readers may see a partial table between batches. Its schema's `annotation.row_count` says how many rows the whole
  publish holds.
- One table holds both people's labels and model proposals that people kept. `accepted_by` and `accepted_kind` say who
  accepted each label, and separate tables under separate grants were not chosen, because no model writes to the
  lakehouse.

- **Not chosen for the runner** (#91): a queue in NATS JetStream or an event of its own, since the work's record is in
  Postgres and a second queue could only disagree with it; and a worker Deployment, since a save beside a run is not slowed
  by it enough to pay for one (`docs/PERFORMANCE.md` § A publish and an export of any size). The runner is kept apart from
  the doors, so the same image could run it alone.

## Consequences

- The same rows encode to the same bytes (measured on pyarrow 25.0.0 across processes), so no body is stored. A
  resume by an image whose pyarrow encodes otherwise is refused, and the publish is abandoned and published again.
- The lakehouse records provenance only for a write that made a version. The annotator reads back each version its
  batches answered and keeps on the project whether every one names the publish's run and inputs.
- An input the workbench's identity may not read is refused before anything is written, never dropped from the run.
