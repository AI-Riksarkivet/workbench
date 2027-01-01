# Workbench

The workbench explores, searches and labels Lance datasets, as one browser app over a few services. It is a client of a
Sjöbod lakehouse, or runs with no lakehouse on any Lance-namespace catalog or bare Lance tables.

Each term says what it is in one or two sentences, then where it lives (_Lives in_), then the words not to use for it
(_Avoid_). Where the code still uses an avoided word, the UI's word is the one kept and the other is a rename to make.

## Language

### Data

**Source**:
A place the workbench reads Lance data from, declared in git with a name and a kind: `sjobod` (a lakehouse, through its
catalog), `namespace` (any Lance-namespace catalog) or `tables` (a bare `.lance` table or a directory of them).
_Lives in_: `workbench.sources`; the chart's `sources` value; `scripts/local-sources.json`.
_Avoid_: store, backend, catalog (for the source itself)

**Annotatable**:
Whether a source's datasets may be sent to a project and labelled. A lakehouse's always are; any other source's only
when git marks it `annotatable: true`.
_Lives in_: `workbench.sources.annotatable`; ADR 0005.
_Avoid_: labelable, writable

**Reader (of a source)**:
A person or organisation git declares may read a source that the workbench authorizes itself (any source that is not a
lakehouse read as the person). A source that names no reader is read by nobody.
_Lives in_: a source's `readers`; `reader` on `source:<name>` in the workbench's OpenFGA.
_Avoid_: viewer (that is a project role)

**Dataset**:
A namespace of a source that holds tables, at any depth, named `<source>~<namespace>` (`lake~acme$corpus`, `scans~`).
It is what the Datasets page lists and what a dataset page opens.
_Lives in_: `workbench.lancekit.registry`; `/datasets/[id]`.
_Avoid_: corpus (the annotator's code name for it), collection, table

**Descriptor**:
The declaration that tells the workbench a dataset's roles: which fields are a row's identity, where its media bytes
are, what to display, how search binds to its columns. One applies, the first there is of: the deployment's file, the
one a person set, the `lance_media.descriptor` stamp a pipeline wrote on a table. A person's over a stamp is an
override: the workbench's own record, which leaves the stamp as it is and gives way to it when cleared. It applies to
the tables at the versions they are read at: one that names a column they lack, or gives a role to a column its views
cannot read, is refused by the role, the column and what it must be, and the dataset is a plain table.
_Lives in_: `workbench.lancekit.descriptor`, `workbench.lancekit.column_kinds`, `workbench.lancekit.registry.applying`;
ADR 0014, ADR 0048.
_Avoid_: schema, metadata, config

**Stamped dataset**:
A dataset a pipeline stamped a descriptor on, whether or not it is the one that applies. (The facts' field `stamped`
is older and says that some descriptor applies: a described dataset, which is what may be sent to a project.)
_Avoid_: media dataset, rich dataset

**Plain table**:
A dataset with no descriptor (or an invalid one), shown from its schema: rows, sorting where Lance orders a column, text
search only where a full-text index is, similar rows only where a vector index is.
_Lives in_: `viewer.services.plain_rows`; the Rows and Row panels; `#lib/plain`.
_Avoid_: raw table, unstamped dataset

**Set-up**:
A person's choice of a plain table's columns for its Map, Graph or Tree, confirmed before anything is drawn and kept
in a saved view. It writes nothing to the source.
_Lives in_: `viewer.services.derived_views`; `#lib/plain/SetupForm.svelte`.
_Avoid_: config, mapping

### Exploring

**Dataset page**:
One dock per dataset, its only navigation; every view of the dataset is a panel in it, and the address carries the view.
_Lives in_: `/datasets/[id]`; `#lib/dock`.
_Avoid_: workbench page, explorer

**Dock**:
The arrangement of panels on a dataset page, split and tabbed, kept per dataset in this browser. It is horizon-layout.
_Lives in_: `#lib/dock`; ADR 0008.
_Avoid_: workspace, layout manager, dockview

**Panel**:
One view inside the dock, of one of three things: every item of the dataset (Results, called Rows on a plain table,
Map, Graph, Tree), the item selected (Player, Values, Similar), or the tables behind them (Query, Schema, Load times).
The dock's menu lists every one under those headings, each said to be for something; the sidebar lists the views of all
items and of the tables, since the others open with what they show. A panel the dataset cannot
feed is offered disabled with its reason.
_Lives in_: `PANELS` in `#lib/dock/layout.ts`, `#lib/dock/panels`; `panelGates` in `#lib/explore/pane-capabilities.ts`.
_Avoid_: pane, widget, tab (a tab is a panel's handle)

**Map**:
The panel that draws every item as a point, near the items it is like. In the code, the addresses and the descriptor it is
the _atlas_.
_Lives in_: `@workbench/atlas`; `#lib/atlas/DatasetMap.svelte`; `services/viewer`'s `/api/atlas` doors.
_Avoid_: atlas (on a screen), embedding view, scatter plot

**Group** (a map's):
Items a map's own column puts together, drawn in one colour. One whose column holds only a number is called by it, "Group 2".
_Lives in_: `frontend/packages/atlas/src/atlas-names.ts`; the descriptor's `atlas_cluster`.
_Avoid_: cluster (on a screen), topic (a topic has a name of its own and a place in a tree)

**Values**:
The panel that lists every column of the item selected, with its type and its value. In the code it is the _row_ panel.
_Lives in_: `#lib/dock/panels/RowPanel.svelte`.
_Avoid_: Row (one letter from Rows, which lists a plain table's rows), details

**Expansion**:
The neighbours of a graph's node added to the graph drawn, in place, by expanding the node; collapsing it takes them away.
_Lives in_: `frontend/packages/graph/src/graph-state.svelte.ts`; `POST /api/graph/neighbours`.
_Avoid_: drill-down, subgraph

**Graph (of a dataset)**:
What a dataset's description says its knowledge graph is: node types, each a table with a key, and relationships, each a
table naming two of them. A node type that is a part of a document is a passage: it says where the others are found and is
not drawn.
_Lives in_: the descriptor's `graph`, `workbench.lancekit.descriptor.GraphBinding`; `#lib/describe/GraphEditor.svelte`.
_Avoid_: graph config, clip, chunk (a passage)

**Filter**:
What an item, or a plain table's row, must meet to be listed or lit: a column, an operator its type offers and a value.
A dataset has one set of them, shared by its Results and its Map (a plain table's Rows and Map); a topic chosen in
the Tree is one. Every row that meets them, and the words searched for, is a _match_: the Map lights all of them.
What is selected, on the map or by the graph or a query, is narrowed by them too.
_Lives in_: `workbench.lancekit.row_filters`, `viewer.services.matches`; `#lib/explore/filters`, `#lib/atlas/lit.svelte.ts`.
_Avoid_: where clause, facet, query (what the Query panel asks)

**Graph selection**:
The rows one or several of a graph's nodes are mentioned in (an entity picked, what an expansion added, a node and its
neighbours, a path followed), listed as the results in place of a search, lit in the Map and sent to a project like any others.
_Lives in_: `explore.mapSelection`; `POST /api/graph/rows`.
_Avoid_: entity filter

**Inspector**:
The Player, Values and Similar panels as the tabs of one group, which opens on the right when something is selected, closes
by its own button and is put away while nothing is: the item's media, its row's values with their types, and the items
nearest it (where the dataset declares vectors to compare by). A plain table's is Values alone.
_Lives in_: `INSPECTOR` and `inspect` in `#lib/dock/layout.ts`.
_Avoid_: details, preview, sidebar

**Similar**:
The items of a dataset most like one of its items, most like first, by the item's own stored vector; each with the
distance Lance answers, said with what it measures. The list stays on the item it was asked of when one of them is opened.
_Lives in_: `viewer.services.neighbours`, `#lib/dock/NeighboursList.svelte`.
_Avoid_: neighbours (what a graph's node is related to), recommendations

**Schema**:
The panel that shows what a dataset is made of: each table with its columns and their types, its row count and
version, its indexes, the role the descriptor gives it and how the tables connect. It is also where a dataset's
descriptor is set and corrected. It is not the descriptor: it shows the tables as they are, described or not.
_Avoid_: description (what the panel reads and sets), mapping, metadata

**Status bar**:
The one line at the foot of a page that has something to say of where it stands: that a dataset is not described yet, how
many tables it has and when they were last written, whether a newer version exists; whether a project's live updates are
connected, and on the labeling canvas its last outcome and the project's state. A page with nothing to say has none.
_Avoid_: bottom bar, footer (a footer is a panel's)

**As of**:
A dataset read as it was when one version of one of its tables was written: every table at the version it was at then. The
page's address names it, by version or by tag, and the status bar says it and leads back to the latest.
_Lives in_: `viewer.services.history`, `#lib/dock/as-of.ts`.
_Avoid_: snapshot, time travel, rollback

**History** (a table's):
A table's versions, newest first, with what each did, who wrote it where a lakehouse records that, and the tags that name
one. Read, never changed.
_Lives in_: `viewer.services.history`, `#lib/dock/TableHistory.svelte`.
_Avoid_: log, changelog

**Panel footer**:
The last line of a panel: what it shows, what a bound or a sample left out, how long it took to load where that was
slow, and the one action on what is listed or selected.
_Avoid_: status bar (that is the page's)

**Load times**:
The panel that lists each read the page made, the latest first: the door in words, what was asked, the tables and their
versions, the rows and bytes, the time, where the answer came from, and the bound that cut it. The reads of one gesture
are one line. It is the person's own view of this tab, kept nowhere else, and starts again on a reload.
_Lives in_: `#lib/dock/panels/ReadsPanel.svelte`; `#lib/api/read-log.svelte.ts`; `workbench.lancekit.read_summary`.
_Avoid_: reads (what it lists), log, console, history (history is the queries a person ran)

**Query**:
A question a person writes over the open dataset, in read-only SQL over its tables or in Cypher over the graph its
description states, and the panel it is written in: the statement, the names it may use, and what it answers, rows a page at
a time or, where a query in Cypher names nodes, a drawing of them. It runs as the person, within bounds the answer names
when they strike. The last ones run are kept in this browser; one saved by name is part of a saved view.
_Lives in_: `#lib/dock/panels/QueryPanel.svelte`, `#lib/query`; `viewer.services.queries`.
_Avoid_: search (which finds rows by words or likeness), console, report

**Saved view**:
A named arrangement of a dataset page: the dock's panels, a plain table's set-ups, the search or node its rows listed, and
the queries saved in it. A dataset may have several and one default. Kept in this browser.
Chosen, made, changed, shared and deleted in the view picker, beside the dataset's name in the header.
_Lives in_: `#lib/dock/ViewPicker.svelte`, `#lib/dock/views.svelte.ts`.
_Avoid_: layout (the older name)

**Saved search**:
A search kept under a name beside the search bar, per dataset, in this browser. It is not a saved view.
_Lives in_: `#lib/explore/components/saved-views.svelte`, `#lib/explore/saved-views.svelte.ts`.
_Avoid_: saved view (the code's file names use it for this; a rename to make)

**Signed media link**:
A short-lived link the viewer signs for one media cell after checking the person's own read; the link is the permission
for `<img>` and `<video>`, which send no token.
_Lives in_: `viewer.api.v1.endpoints.signed_media`; ADR 0010.
_Avoid_: presigned URL (that is a store's own link, used only for an External blob)

**Frame thumbnail**:
A small copy of an item's frame (a page's picture), kept beside it in its dataset's table and drawn in its place wherever
the item is a tile.
_Lives in_: a descriptor's `frames`; `workbench.lancekit.descriptor.FrameBinding`.
_Avoid_: preview, document thumbnail (one picture of a whole document)

### Projects

**Organisation**:
The group above projects. Its admins administer it and its members may create and list projects.
_Lives in_: `org:<name>` in the workbench's OpenFGA; declared in the chart's `auth.fga.orgs`.
_Avoid_: tenant (the annotator's field name), org (in prose), workspace

**Lakehouse tenant**:
What a client holds in a Sjöbod lakehouse: a project, its warehouses, and the grants on them. Sjöbod's term (its
`make k3s-tenants`), and nothing to do with an organisation. The workbench's is declared by the lakehouse's
administrator, never by the workbench's release.
_Lives in_: `deploy/lakehouse-tenant.yaml` (the development estate's); `docs/DEPLOY.md` § What the workbench needs from
a lakehouse; ADR 0044.
_Avoid_: tenant alone, the workbench's tenant (for an organisation)

**Project**:
A piece of labeling work: the items sent to it, its ontology, its rules (review, consensus, lease), its people and
their roles. It is published as a whole.
_Lives in_: `annotator.projects.models.AnnotationProject`; `/projects/[project]`.
_Avoid_: job, campaign

**Project state**:
Where a project stands: draft, labeling, labeling closed (`frozen` in the code), publishing, published, publish failed,
archived. Items are sent only in draft or labeling; a publish starts only once labeling is closed (or after a failed one).
_Lives in_: `annotator.projects.machines.PROJECT_EDGES`.

**Role**:
What a person may do on a project, highest first: owner > manager > reviewer > annotator > viewer. Each role holds every
right of the roles below it; an organisation's members are viewers of its projects.
_Lives in_: `workbench/governed/auth/model.fga`.
_Avoid_: permission (a permission is one right a role grants, such as `can_review`)

**Ontology**:
A project's one definition of what is labelled: its classes, the tools each class is drawn with, their attributes, and
the relations between shapes. Each version of it is kept once. A task keeps the version it was started with; a
class changed later reaches only items nobody has started.
_Lives in_: `annotator.projects.ontology.LabelOntology`; ADR 0006.
_Avoid_: label schema, template, taxonomy

**Class**:
One entry of the ontology: a name a shape is labelled with, what it means and an item that shows it, its colour, and the
tools it may be drawn with. A class may stand under another, at most five levels deep, and takes from it what it does not
say itself: its tools, transcription and meaning. It has the attributes of every class above it beside its own, its own in
place of one of the same name, and a colour of its own, set or the app's by its place. Its keys on the canvas and in the Label grid are the
digits 1 to 9, given to the first nine classes that may be chosen, in the ontology's order.
_Lives in_: `annotator.projects.ontology.LabelClass`; the app's `#lib/labels/class-tree.ts`.
_Avoid_: label (a label is a class given to a shape), category

**Class that groups**:
A class that only holds the ones under it: it is never offered, and no label may carry it.
_Avoid_: folder, abstract class, supercategory

**Branch**:
A class and every class under it, at any level. Filtering items by a class, hiding one on the canvas, requiring one and
naming one at an end of a relation all mean its branch.
_Avoid_: subtree, hierarchy

### Items and work

**Item**:
One thing sent to a project to be labelled: a page, a recording, a film or a text row of a dataset, captured with its
dataset's table and version at send.
_Lives in_: a task's `source` (`ItemSource`).
_Avoid_: chunk, sample, document (a document is the media an item may belong to)

**Unit**:
The row an item names, written as a key path: its document's key, then one segment for each other field of the item's
key. A task's work is its item's first unit.
_Lives in_: `annotator.annotations.unit`; `access.work_unit`.
_Avoid_: key (the key is how a unit is written), frame

**Task**:
One item's place in a project, holding its state, who holds it, its review history and its draft. An item sent to a
consensus project becomes several tasks, one per replica.
_Lives in_: `annotator.projects.models.Task`.
_Avoid_: job, assignment

**Task state**:
Where a task stands: unassigned, claimed, in review, changes requested, accepted, skipped.
_Lives in_: `annotator.projects.machines.TASK_EDGES`.

**Claim**:
A person taking an unassigned (or sent-back) task to label it. Only the holder of a claim edits the task's work.
_Lives in_: the `claim` event; a manager's `assign` makes the same claim for someone else.
_Avoid_: lock, checkout

**Lease**:
How long a claim lasts unless renewed, read against the database's clock; a lapsed lease reads as released with no
timer. Each save renews it.
_Lives in_: a task's `lease_expires_at`; the project's lease setting.
_Avoid_: timeout, reservation

**Replica**:
One of the copies of an item a consensus project sends, each labelled by a different person, who never sees a sibling's
work. A screen says "Copy 1 of 2"; the code and its doors say replica.
_Lives in_: a task's `replica_of`; `Task.holders`.
_Avoid_: duplicate; replica on a screen

**Consensus**:
A project's rule that each item is labelled independently by several people (its replicas, 1 to 5), after which a
manager picks one replica's work.
_Lives in_: the project's `consensus_n`; `Adjudication`.
_Avoid_: agreement, voting

**Adjudication**:
A manager's pick of one replica's work for a consensus item. It is a pick, never a blend.
_Lives in_: `annotator.projects.models.Adjudication`; `AdjudicationPanel`.
_Avoid_: merge

**Draft**:
A task's work in progress: its shapes and links, kept in the annotator's Postgres until the project is published.
_Lives in_: the `drafts` table; `AnnotatorStore.change_draft`; ADR 0004.
_Avoid_: annotations table, working table

**Revision**:
The number of a draft's current state. A save names the revision it was made on and is refused if the draft moved on.
_Lives in_: `Draft.revision`; `X-Annotations-Version`.
_Avoid_: version (a version is a Lance table's)

**History**:
The saves a draft keeps (its last 50 within 8 MiB), each with what undoes it, so a past save can be read back and a save
can be undone on the server.
_Lives in_: the `draft_history` table; the History panel; `POST /api/annotations/<unit>/revert`.
_Avoid_: versions, audit log

### Labels

**Shape**:
One label on an item's unit: a box, polygon, mask, point, line, time segment, whole-item tag or text span, with its
class, attributes and who made it.
_Lives in_: `annotator.projects.models.Shape`.
_Avoid_: annotation (in prose, for one shape), object

**Region**:
A shape drawn on a picture or a film frame, or on a recording's time line (a segment).
_Avoid_: area, box (a box is one kind of region)

**Tag**:
A shape about the whole item, with no geometry. The Label grid labels items with tags only.
_Lives in_: `shape_type: "tag"`.
_Avoid_: classification, item label

**Span**:
A shape over a stretch of text, by its start and end in code points, inside a text row.
_Lives in_: a `text` shape with `char_start` and `char_end`; `#lib/canvas/text`.
_Avoid_: highlight, entity (in prose)

**Link**:
A named edge from one shape to another in the same draft.
_Lives in_: `annotator.projects.models.Link`; the ontology's relations.
_Avoid_: relation (the ontology's word for a kind of link), edge

**Proposal**:
A shape a model made, in an item's work, that no person has kept yet. It is shown as proposed until someone keeps or
removes it, names its model, the model's version and its score, and keeps naming them once kept. An item holding one
cannot be submitted or accepted. Assist makes them. The shapes a sender attaches to an item at send (a task's
`prediction` list, source `bulk`) are not proposals: they name no model and stay outside the item's work. One that
labels the whole item, a tag, reaches it only when a person takes it: on the canvas's side panel, or by its label's key
in the Label grid.
_Lives in_: a draft's shape with `status: "prediction"`, `source: "model:<name>"`, a `model_version` and a
`confidence`.
_Avoid_: prediction (the code's word), suggestion, pre-annotation

**Assist**:
Asking a model, from the canvas, for proposals on the open item, with the prompts that model takes: words, a drawn
box, clicks.
_Lives in_: `GET /api/assist/models`, `POST /api/assist/<unit>`; `#lib/canvas/AssistPanel.svelte`.
_Avoid_: auto-label (that is a batch job, which is not part of the workbench), AI

**Model endpoint**:
An address the workbench is given and calls for a model's answer, by the model protocol. The workbench deploys no model.
_Lives in_: `annotator.model_endpoint`; `docs/model-protocol.md`; the chart's `models.endpoint`.
_Avoid_: model server (the workbench runs none), backend

**Model version**:
Which model, at which version, made a proposal. Every proposal carries it, so two versions can be compared.
_Avoid_: checkpoint, run

**Judge**:
A model that assesses labels people made on an item and flags the ones it disagrees with, for a reviewer. It decides
nothing: a reviewer accepts or sends back. A screen calls it the _checking model_.
_Avoid_: judge on a screen, AI reviewer, auto-review, validator

**Sampling**:
Choosing which items are labelled next, or which items enter a project at all, by a strategy a project sets: the items
a model is least sure about, the items least like those already labelled, or a mix. A person can always override it.
_Avoid_: active learning (the training side is not the workbench's), smart queue

**Doubt**:
How unsure a model is of an item: 1 less its confidence, from a score column in the item's dataset or from the model
endpoint's proposals. What least sure orders by.
_Avoid_: uncertainty score, entropy

**Novelty**:
How unlike the labelled items an item is: the cosine distance from its embedding to the nearest labelled item's. What
least alike orders by.
_Avoid_: diversity score, outlier score

**Score column**:
A column of a dataset that a pipeline wrote a model's confidence per row into, named with its model by the dataset's
descriptor. A project sampling by that model reads it and asks no model.
_Avoid_: prediction column, uncertainty column

**Proposal** (a send's):
The items sampling chose from the candidates a person has in hand, kept by the annotator so the send that names it
records which items were sampling's choice and which the person's. Not a model's proposal, which is a label a model
suggests on an item.
_Avoid_: recommendation, suggestion

**Learning loop**:
People's kept, changed and removed proposals become published labels; a pipeline outside the workbench trains a model
on them; the new model version answers at the model endpoint. The workbench publishes and shows versions; it trains
nothing.
_Avoid_: reinforcement learning (no policy or reward is involved), retraining (the workbench does none)

### Screens

**Home**:
Where a person lands after signing in: the items that wait for them in each project, the publishes running or failed, and
where they were last.
_Lives in_: `/`; `#lib/home`; `GET /waiting`.
_Avoid_: dashboard, inbox, start page

**Data**:
The menu's place for looking: every dataset the reader may open, searched and shown, never changed. Its page is Datasets.
_Lives in_: `/datasets`; `#lib/nav-names.ts`.
_Avoid_: Explore (the code's name for this half)

**Work**:
The menu's place for doing: the projects whose items are labeled, reviewed and published. Its page is Projects.
_Lives in_: `/projects`; `#lib/nav-names.ts`.
_Avoid_: Annotate (the code's name for this half)

**Canvas**:
The page where one task's item is labelled: a picture, a recording or film on one time line, or a text.
_Lives in_: `/projects/[project]/tasks/[task]`; `#lib/canvas`.
_Avoid_: editor, labeling page

**Items**:
A project's screen of what is labeled in it, looked at four ways, each with its count: To label, To review, Labeled and
All. All lists, filters, sorts and pages them, with counts per state and per person and actions on many at once.
_Lives in_: `ItemsScreen.svelte`, `DataManager.svelte`; `GET /projects/{id}/tasks`.
_Avoid_: data manager (the code's name), queue, task list

**Label grid**:
A project's items as pictures: a keyboard grid of those open to the reader, labelled with tags by digit, many at a time,
one save per item, undone on the server.
_Lives in_: `LabelGrid.svelte`, `label-grid.ts`, `label-run.ts`.
_Avoid_: bulk grid, bulk screen

**Browse**:
The read-only pass over a project's items that hold work (Labeled, on a screen), opened on the canvas.
_Lives in_: `?pass=browse`; `BrowsePanel.svelte`.
_Avoid_: gallery

**Review pass**:
A reviewer's walk through the items waiting for review, one at a time on the canvas, with a verdict on each by button
or key.
_Lives in_: `?pass=review`; the project's To review (`?tab=review`).
_Avoid_: review queue

**Verdict**:
A reviewer's answer on an item in review: Accept, Fix and accept (accept with the reviewer's own changes), or Send back
(with a note, to the person who submitted it).
_Lives in_: the `accept`, `fix_and_accept` and `request_changes` events; `VERDICTS` in `#lib/projects/presentation.ts`.
_Avoid_: request changes and "Accept with my fixes" (both shown in the UI today; renames to make), approve, reject

**Publish**:
Writing a project's accepted work out of the workbench, once its labeling is closed, as a whole. Today the one target is a table in the
lakehouse, written as the workbench's own client into `annotations$<organisation>` (the organisation's namespace of the
deployment's publish warehouse, ADR 0038), a new table each time, in keyed batches; a Lance table on S3 and export files are wanted too. Its columns are
`docs/PUBLISHED-LABELS.md`. A dataset's page shows an item's published labels in the Player, and the datasets page
lists the tables publishes wrote under "Published labels", apart from the datasets.
_Lives in_: `annotator.projects.lakehouse.PublishRunner`; the Publish tab; ADR 0013.
_Avoid_: export (one of the targets), sync, promote

### Look

**Appearance**:
A person's choice of look, kept in this browser: a mode (light, dark or the system's), a theme, and optionally an accent
colour of their own, corrected until it reads.
_Lives in_: the account menu; `#lib/appearance-options.ts`; ADR 0017.
_Avoid_: skin, branding

**Theme**:
One of the shipped colour sets, each in light and dark: Ink (the default), Fjord, Paper, Moss, Contrast.
_Lives in_: `@ui-kit/core`'s themes; `data-theme` on `<html>`.
_Avoid_: palette

**Design system**:
`@ui-kit/core`: the tokens, themes, components and the one Storybook, in its own repository, which the app pins by
commit.
_Lives in_: the design system's repository, at the commit `frontend/app/package.json` pins; ADRs 0015, 0016.
_Avoid_: UI kit
