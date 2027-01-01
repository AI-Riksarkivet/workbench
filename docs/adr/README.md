# Architecture decision records

One numbered file per decision, so code, rows and docs cite a permanent record. This is the workbench's only decision
log; the history the comment rule in `CLAUDE.md` keeps out of code comments belongs here or in a commit message.

## Numbering and format

- A record is one file, `NNNN-<slug>.md`, numbered in the order it was recorded, from `0001`. A new decision takes the
  next free number; a number is never reused, and a record is never renumbered.
- The title is `# NNNN. <the decision, as a sentence> (<date decided>)`.
- A `**Status:**` line sits under the title, with the decision's source: who decided, when, and through what (the
  question tool, an issue comment, a commit), quoting the owner's words where they were recorded. Where a reason or a
  word was not recorded, the record says "not recorded" rather than supplying one.
- Then three short sections: **Context** (what the decision answered), **Decision**, **Consequences** (what follows,
  including what it rules out). A **Considered options** section is added only when the rejected options are worth
  remembering, each judged against the four facts (`CLAUDE.md`).
- Status values: **accepted** (it describes how the workbench works or will work), **amended** (a later record changed
  part of it; both name each other), **superseded by NNNN** (a later record replaced it), **retired** (what it decided
  about is gone). A superseded or retired record is kept as written.
- An ADR the owner decided is reopened only by the owner. An agent that finds one wrong says "reopen ADR NNNN" with the
  evidence, in a question to the owner.

Records 0001 to 0017 were written on 2026-11-20 from decisions already made between 2026-11-06 and 2026-11-18, recorded
in issues #1, #7, #9 and #10, their comments, and the commit messages named in each.

## Index

| ADR | Decision | Decided | Status |
| --- | --- | --- | --- |
| [0001](0001-the-workbench-is-a-client-of-sjobod-or-runs-without-it.md) | The workbench is a client of Sjöbod through its published contract, or runs without Sjöbod on any Lance source | 2026-11-06, 2026-11-16 | accepted |
| [0002](0002-one-browser-only-app.md) | One browser-only app, no micro-frontends | 2026-11-14 | accepted |
| [0003](0003-sign-in-at-any-oidc-provider-and-authorization-of-its-own.md) | Sign-in at any OIDC provider; authorization is the workbench's own | 2026-11-14, 2026-11-16 | accepted |
| [0004](0004-work-in-progress-lives-in-the-annotators-postgres-until-publish.md) | Work in progress lives in the annotator's Postgres until publish | 2026-11-17 | accepted |
| [0005](0005-data-outside-sjobod-is-labelable-only-when-marked-in-git.md) | Data outside Sjöbod is labelable only when its source is marked annotatable in git | 2026-11-17 | accepted |
| [0006](0006-classes-changed-after-sending-reach-unstarted-items-only.md) | Classes changed after sending reach only items nobody has started | 2026-11-17 | accepted |
| [0007](0007-every-canvas-renders-with-webgpu-only.md) | Every canvas renders with WebGPU only | 2026-11-14 | accepted; amended by 0046 |
| [0008](0008-the-dock-is-horizon-layout.md) | The dock is horizon-layout, in the app's own code | 2026-11-14 | accepted; amended by 0052 |
| [0009](0009-the-workbench-runs-no-dapr.md) | The workbench runs no Dapr | 2026-11-16 | accepted |
| [0010](0010-a-signed-media-link-is-the-permission.md) | A signed media link is the permission | 2026-11-14 | accepted |
| [0011](0011-flows-is-parked.md) | Flows is parked | 2026-11-18 | superseded by 0041 |
| [0012](0012-updates-are-fully-live.md) | Other people's changes appear as they happen | 2026-11-18 | accepted |
| [0013](0013-publish-has-three-targets.md) | Publish has three targets: a Sjöbod table, a Lance table on S3, export files | 2026-11-18 | accepted |
| [0014](0014-a-descriptor-comes-from-a-pipeline-stamp-or-a-person.md) | A table's descriptor comes from a pipeline stamp or from a person in the app | 2026-11-18 | accepted |
| [0015](0015-the-design-system-lives-in-its-own-repository.md) | The design system lives in a repository of its own, and Svelte Bits is never copied into it | 2026-11-18 | accepted |
| [0016](0016-the-app-takes-its-design-system-by-a-pinned-commit.md) | The app takes its design system by a pinned commit | 2026-11-18 | accepted |
| [0017](0017-colours-are-the-persons-theme.md) | Colours are the person's theme | 2026-11-18 | accepted |
| [0018](0018-supported-browsers-are-chromium-with-a-gpu.md) | The supported browsers are current Chrome and Edge on a machine with a GPU | 2026-11-20 | accepted |
| [0019](0019-an-unconfirmed-proposal-cannot-be-submitted.md) | An item with an unconfirmed proposal cannot be submitted | 2026-11-20 | accepted |
| [0020](0020-a-reload-keeps-the-session-through-the-issuers-own.md) | A reload keeps the session through the issuer's own session, with no token stored | 2026-11-20 | accepted |
| [0021](0021-the-old-frontends-are-deleted-while-flows-is-parked.md) | The old frontends are deleted while flows is parked | 2026-11-20 | accepted; amends 0011; amended by 0041 |
| [0022](0022-a-saved-view-is-shared-by-its-link.md) | A saved view is shared by its link | 2026-11-20 | accepted |
| [0023](0023-the-workbench-calls-model-endpoints-and-deploys-none.md) | The workbench calls model endpoints and deploys no model | 2026-11-20 | accepted |
| [0024](0024-the-code-is-licensed-apache-2-0.md) | The code is licensed Apache-2.0 | 2026-11-20 | accepted |
| [0025](0025-live-covers-a-projects-screens-and-the-canvas.md) | Live updates cover a project's screens and the canvas; dataset pages wait | 2026-11-20 | accepted; scopes 0012 |
| [0026](0026-a-judge-flags-labels-for-a-reviewer-and-decides-nothing.md) | A judge flags labels for a reviewer and decides nothing | 2026-11-20 | accepted |
| [0027](0027-sampling-orders-a-queue-and-selects-items-by-a-projects-strategy.md) | Sampling orders a queue and selects items, by a project's strategy | 2026-11-20 | accepted |
| [0028](0028-the-learning-loop-trains-outside-the-workbench.md) | The learning loop trains outside the workbench | 2026-11-20 | accepted |
| [0029](0029-a-first-model-slice-comes-before-the-loop-on-the-lakehouse.md) | A first model slice comes before the loop on the lakehouse | 2026-11-20 | accepted |
| [0030](0030-the-workbench-states-its-own-model-protocol.md) | The workbench states its own model protocol | 2026-11-20 | accepted; its adapter part replaced by 0032 |
| [0031](0031-a-project-may-accept-confident-proposals-with-a-sample-checked-by-a-person.md) | A project may accept confident proposals, with a sample checked by a person | 2026-11-20 | accepted; amends 0019 |
| [0032](0032-a-model-backend-is-a-ray-serve-deployment-that-speaks-the-protocol.md) | A model backend is a Ray Serve deployment that speaks the protocol | 2026-11-20 | accepted; replaces the adapter part of 0030 |
| [0033](0033-a-judge-is-asked-in-a-persons-request.md) | A judge is asked in a person's request, once per submission | 2026-11-22 | accepted; refines 0026 |
| [0034](0034-a-sampling-number-is-read-or-asked-in-a-persons-request.md) | A sampling number is read or asked in a person's request, and kept beside the task | 2026-11-22 | accepted; refines 0027 |
| [0035](0035-a-send-proposal-is-the-servers-and-each-item-records-who-chose-it.md) | A send's proposal is the server's, and each item records who chose it | 2026-11-22 | accepted; refines 0027 |
| [0036](0036-the-workbench-is-given-its-postgres-by-address.md) | The workbench is given its PostgreSQL by address and runs no database operator | 2026-11-23 | accepted |
| [0038](0038-a-publish-writes-to-the-workbenchs-own-warehouse-in-keyed-batches.md) | A publish writes to the workbench's own warehouse, a new table each time, in keyed batches | 2026-11-30 | accepted; amended by 0044 and 2027-01-01 (#91) |
| [0039](0039-an-export-writes-the-published-rows-to-a-granted-s3-location.md) | An export writes the published rows to an S3 location the workbench was granted | 2026-12-03 | accepted; amended 2027-01-01 (#91) |
| [0040](0040-a-projects-changes-are-told-over-a-stream-the-browser-reads-with-its-own-token.md) | A project's changes are told over a stream the browser reads with its own token | 2026-12-04 | accepted |
| [0041](0041-flows-leaves-the-workbench.md) | Flows leaves the workbench | 2026-12-05 | accepted; supersedes 0011, amends 0021 |
| [0042](0042-the-annotators-schema-is-applied-once-a-release-by-a-migration-job.md) | The annotator's schema is applied once a release by a migration Job | 2026-12-08 | accepted; amends 0036 |
| [0043](0043-media-is-parsed-by-derive-which-holds-no-grant.md) | Stored media is parsed by derive, which holds no grant | 2026-12-08 | accepted |
| [0044](0044-the-lakehouse-declares-the-workbenchs-access-and-the-workbench-only-asks.md) | The lakehouse declares the workbench's access; the workbench's release declares nothing there and only asks | 2026-12-11 | accepted; amends 0038 |
| [0045](0045-a-video-is-decoded-by-the-app-and-its-sound-is-the-clock.md) | A video is decoded by the app, drawn from a ring of textures, and its sound is the clock | 2026-12-11 | accepted |
| [0046](0046-the-labeling-canvas-draws-on-the-workbenchs-own-renderer-and-pixi-is-gone.md) | The labeling canvas draws on the workbench's own renderer, and pixi is gone | 2026-12-12 | accepted; amends 0007 |
| [0047](0047-undo-reaches-saved-edits-and-the-canvas-saves-itself.md) | Undo reaches saved edits, and the canvas saves itself after quiet and on leaving | 2026-12-13 | accepted; amends 0031 |
| [0048](0048-a-persons-description-of-a-dataset-comes-before-its-pipelines-stamp.md) | A person's description of a dataset comes before its pipeline's stamp | 2026-12-20 | accepted, built; amends 0014 |
| [0049](0049-a-persons-sql-runs-in-a-process-of-its-own-over-tables-opened-by-uri.md) | A person's SQL runs in a process of its own, over tables opened by their locations | 2026-12-22 | accepted, built; extended by 0050 |
| [0050](0050-a-graph-is-asked-in-cypher-where-a-table-is-asked-in-sql.md) | A graph is asked in Cypher where a table is asked in SQL | 2026-12-23 | accepted, built; extends 0049 |
| [0051](0051-what-lance-read-of-a-source-is-shared-by-everyone-who-reads-it.md) | What Lance read of a source is shared by everyone who reads it, and nobody's authority is | 2026-12-25 | accepted, built |
| [0052](0052-the-dock-is-shared-through-the-design-system.md) | The dock is shared through the design system | 2026-12-26 | accepted, built; amends 0008 |
| [0053](0053-one-set-of-filters-for-a-dataset-and-every-match-on-its-map.md) | A dataset has one set of filters, and its map lights every match | 2026-12-27 | accepted, built |
| [0054](0054-a-change-is-told-once-for-many-people-and-a-page-reads-only-the-items-it-names.md) | A change is told once for many people, and a page reads only the items it names | 2027-01-01 | accepted, built; amends 0040 |
| [0055](0055-a-projects-classes-are-stored-once-a-version-and-a-started-task-names-its-own.md) | A project's classes are stored once a version, and a started task names its own | 2027-01-01 | accepted, built |
