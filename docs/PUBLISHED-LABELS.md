# The published labels

What a publish writes to the lakehouse, so a pipeline can train on it with no workbench: one Lance table per publish,
its columns below. The schema is `PUBLISHED_LABELS_SCHEMA` in `services/annotator/src/annotator/projects/publish.py`,
and that file is the truth where this page and it disagree.

## Where it is

A project's publishes land in its organisation's namespace of the lakehouse warehouse the workbench publishes to,
`<warehouse>$<organisation>`: the chart's `publish.warehouse` (the annotator's `ANNOTATOR_PUBLISH_WAREHOUSE`, default
`annotations`), so `annotations$acme` for the organisation `acme`. The publish creates the namespace when it is missing.
One namespace per organisation, directly under the warehouse: it is the unit a reader is granted (below), and a level
more (`annotations$acme$published`) would name nothing a grant needs. An organisation's id is a lakehouse name (lowercase
letters, digits and hyphens, 3-63), or its projects cannot be published, and the publish says so. The workbench's
service identity holds `writer` on the warehouse and on nothing else, granted by the lakehouse's administrator
(docs/DEPLOY.md § What the workbench needs from a lakehouse).

Each publish is a new table, `<warehouse>$<organisation>$<project slug>_<first 12 of the publish id>`. A project
published again after it was reopened is a new table; the project records the newest (`project.published.table_id`).
A publish that failed and could not be resumed was abandoned (`abandon_publish`); the partial table it left is named on
the project (`project.abandoned_publishes`) and never reaches its `annotation.row_count`.

## Who reads it

A person reads an organisation's published labels on their own grant: `reader` on its namespace, which reaches every
table under it (Sjöbod's `model.fga` at `a4b14703c`: a table's `reader_effective` is `reader or writer_effective or
reader_effective from parent`, its parent the namespace, and `can_read_data` is `reader_effective`). People cannot be
declared in values; a person's role is made at the catalog's access door by someone who may grant it (`can_grant_reader`
on the namespace: who manages its grants, the warehouse's administrator), and no upgrade revokes it:

```bash
curl -X POST "$CATALOG/management/v1/namespace/annotations%24acme/access/grant" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"user": "dex~<the person'"'"'s subject>", "relation": "reader"}'
```

The `user` is the person's principal as the lakehouse names them (`<idp id>~<subject>`; the catalog's
`GET /management/v1/me` answers a signed-in person's own). A pipeline's service identity is granted the same way, or
declared on the warehouse in its own values. The workbench grants nobody anything there.

Every write of a publish names its run: the run id is the publish id as a UUID, the job `annotator` /
`annotate.publish`, and its inputs are the lakehouse tables its items were read from, at the versions the items were
sent from. The lakehouse records it on every version the publish committed
(`GET /management/v1/table/{id}/provenance?version=<v>`), and the annotator reads that back once the publish is
written and shows it on the project's Publish screen.

## Whole or partial

A publish is written in batches of at most `ANNOTATOR_PUBLISH_BATCH_BYTES` of Arrow body (16 MiB, and no more), cut when it first
runs and kept by every later run of it: the table's create carries the first, and each further batch is an insert, one
version each. Between two batches a reader sees a partial table (owner, 2026-11-30). A table holds the whole publish
once it holds `annotation.row_count` rows, a key its schema carries from its first version:

```python
ds = lance.dataset(namespace_client=ns, table_id=table_id)
whole = ds.count_rows() == int(ds.schema.metadata[b"annotation.row_count"])
```

The version the last batch committed is the project's `published.version`; a pipeline that pins a version reads at it.

The schema's metadata also carries `annotation.project_id`, `annotation.publish_id`, `annotation.task_count`,
`annotation.accepted_count`, `annotation.skipped_count`, `annotation.batch_count`, `annotation.review_required`,
`annotation.label_classes` (comma-separated, sorted) and `annotation.task_kind` (the ontology's kind; empty for none).

## The format's version

The rows below are **label format version 5**, named in the schema's metadata as `annotation.format_version` (`"5"`, as
schema metadata is a string map). The number moves with any change to what the rows say, and it is the same number the
workbench's draft of each item and the wire table its canvas reads name (`annotator.projects.label_format`). A table's
create fixes it: a later insert does not replace a Lance table's schema metadata and compaction keeps it (measured on
pylance 15.0.0), so every version of a published table names the format it was created in. Every export names it the
same way, and a `huggingface` export's card says it too.

```python
assert ds.schema.metadata[b"annotation.format_version"] == b"5"
```

A table with no `annotation.format_version` key predates versioning and is test data: nothing is published before
production, and no reader is kept for it. Inside the workbench, every draft names its version: the annotator's database
holds each to one (the release's migration, schema revision 4, moves every draft to version 2: a time on an audio or a
video item becomes whole microseconds in the time base 1/1000000, and a time on any other item is dropped; revision 5
moves it to version 3, whose drafts hold what version 2's do, § Class; revision 6 moves it to version 4, turning each
brush mask held as a PNG picture into its run lengths, § Masks; revision 8 moves it to version 5, whose drafts hold what
version 4's do), its store refuses a draft naming none or another, by
name, and the app refuses a wire table or a draft that does.

## The rows

One row per label, and one row per item that has none:

- an **accepted** item contributes one row per label (a shape a person drew, changed or kept), or, with none, one row
  whose `shape_type` is `none`;
- a **skipped** item contributes one row, `shape_type` `none` and `task_outcome` `skipped`, and none of its draft's shapes.

A model's proposal nobody kept, and a shape a person turned down, are not labels and are never published.

### Columns every row carries

| column | type | what it holds |
| --- | --- | --- |
| `project_id`, `project_slug`, `publish_id`, `task_id` | string | which project, publish and item (task) the row comes from |
| `task_outcome` | string | `accepted` or `skipped` |
| `item_source_kind` | string | how the item was sent: `chunks`, `scope` or `corpus` |
| `item_dataset` | string | the dataset the item was sent from (`<source>~<namespace>`) |
| `item_keys` | list of string | every key the send named for the item, in order: the row of `item_table` the labels belong to, by the dataset's key columns, each value percent-encoded and joined with `/` |
| `item_table` | string | the table the item's row was read from (`<source>~<id>`), null where the send captured none |
| `item_table_version` | int64 | that table's version the item was sent from |
| `item_table_uuid` | string | the lakehouse's identity of that table (`sjobod.uuid`), which a table made again under the same name does not share; null for another source |
| `annotated_by`, `annotated_at` | string, timestamp | who submitted the item and when; `''` for an item skipped before anyone submitted it, and for one its project accepted automatically (`annotated_at` is then the acceptance's instant) |
| `reviewed_by`, `reviewed_at`, `review_action` | string, timestamp, string | who reviewed it, when, and how (`accepted`, `fix_and_accept`); `''` and `none` where review was waived |
| `lead_time_seconds` | float32 | how long the item was held to be labelled, in seconds: its claims added up, each from the claim (or the assignment) to what ended it: its submit, its skip, its release, its lease lapsing, or the project's automatic acceptance taking it (accepting it, or handing it to review). It is time held, not time worked: a pause counts, and so does an abandoned claim until its lease lapsed. The time nobody held the item and the time it was in review do not count. Null where the item's record no longer holds every claim (it keeps the last 200 steps). 0 on every row of a table says that nobody held its items, or that it was published before the workbench measured this, in December 2026 |
| `published_at` | timestamp | the publish's instant, the same on every row |

### The label

| column | type | what it holds |
| --- | --- | --- |
| `annotation_id` | string | the label's id, which `parent_id` and `links` refer to; `''` on a `none` row |
| `shape_type` | string | `bbox`, `polygon`, `mask`, `keypoint`, `polyline`, `segment`, `tag`, `text`, or `none` |
| `label` | dictionary (int32, string) | its class, a dictionary of the class names (§ Class) |
| `label_path` | list of string | that class with the classes it stands under, from the top down and itself last, as the item's project had them when it was sent (§ Classes under classes); null on a row with no label |
| `attributes` | JSON | the class's typed attributes as the ontology declares them (`{}` for none), filterable with `json_get_*` |
| `links` | JSON | the relations leaving this label, `[{"name", "to"}]`, `to` an `annotation_id` of the same publish |
| `group` | string | a group the label belongs to: a video track's id |
| `time_start`, `time_end` | int64 | where the label is in its media's time, as whole units of its time base (§ Time); null on a row with no time |
| `time_base_num`, `time_base_den` | int32 | the time base: one unit lasts `time_base_num`/`time_base_den` seconds, in lowest terms; null with the times |
| `difficult` | bool | marked difficult |
| `source` | string | where the shape came from: `human`, `model`, `bulk` (suggested when the item was sent, and taken by a person), `import`; `''` on a `none` row |
| `model_id` | string | for a `model` row, the model that proposed it, as the deployment's model endpoint names it |
| `model_version`, `confidence` | string, float32 | that model's version and its score for the proposal |
| `accepted_by` | string | who stands behind the label: the person who drew or last changed it, or who kept the model's proposal; for a `model-auto` label, the model, `model:<name>` |
| `accepted_kind` | string | `person`, or `model-auto` for a model's proposal the project's automatic acceptance took with no person (ADR 0031): every proposal on the item was one the workbench asked the model for, unchanged by any person and scored at or above the threshold; its `model_id`, `model_version` and `confidence` say which model, at which version and score. An item a manager reopened is people's work again, and publishes as `person`. On a consensus project each replica is accepted on its own |
| `auto_threshold` | float32 | for a `model-auto` label, the score threshold the item was accepted under; null on every other row |
| `auto_checked` | bool | for a `model-auto` label, whether the item was drawn for a person's check, who then upheld it (`reviewed_by`, `review_action`); null on every other row |
| `created_at`, `updated_at` | timestamp | when the label was made and last changed |

### By modality

**Image shapes** (`shape_type` `bbox`, `polygon`, `mask`, `keypoint`, `polyline`). Coordinates are the item picture's
pixels, the origin its top-left corner:

- `bbox`: `x`, `y` (top-left), `width`, `height`, and `rotation`, the oriented box's angle in radians (as the canvas draws it; 0 for none).
  `rotation` is read for a `bbox` alone: a `polygon` a person made of a turned box keeps the box's angle there, and its
  points are already where the box was drawn;
- `polygon`, `polyline`, `keypoint`: `polygon` is the points flattened, `[x0, y0, x1, y1, ...]`, and `x`, `y`, `width`,
  `height` their bounding box. A `polygon` whose outline crosses itself is read by the even-odd rule, as pycocotools and
  Pillow fill one: a point is inside when a line from it to far away crosses the outline an odd number of times, so both
  halves of a figure eight are inside and a loop within a shape is not;
- `mask`: `mask` is the mask's run lengths and `mask_height`, `mask_width` the rows and columns of the picture they
  cover, laid over the row's box (§ Masks). A semantic or instance mask is one row per class or instance.

**Recording segments** (audio, `shape_type` `segment`): `time_start` and `time_end`, samples from the recording's
start (§ Time); `label` the segment's class (a speaker, a part).

**Video tracks and keyframes** (`shape_type` `bbox`, `group` the track): each row is one keyframe of a track, its box on
frame `time_start` (`time_end` the same frame). Between two keyframes of one `group` the box is interpolated linearly; a
keyframe of no area (`width` or `height` 0) ends the track until the next. A region in time with no box is a `segment`
row, as for a recording.

### Masks

A brush mask is three columns, null on every row that is not a mask:

| column | type | what it holds |
| --- | --- | --- |
| `mask` | string | the mask's run lengths, COCO's compressed counts as pycocotools writes them |
| `mask_height`, `mask_width` | int32 | the rows and columns of the picture the counts cover, each 1 to 8192 |

The convention is COCO's, so pycocotools reads a row as it is, with no conversion of the counts:

```python
from pycocotools import mask as coco

pixels = coco.decode({"size": [row["mask_height"], row["mask_width"]], "counts": row["mask"]})  # uint8, 1 inside
```

Exactly: the picture's pixels are taken in column-major order (down its first column, then the next), and the counts
are the lengths of the runs of equal pixels, the first run of pixels outside the mask (0 when the first pixel is in it),
alternating from there and summing to `mask_height * mask_width`. The string writes each count past the third as its
difference from the count two before it, each number in 5-bit groups, least significant first, each group the character
`48 + group` with bit 5 set while more groups follow and bit 4 the sign of the last (pycocotools' `maskApi.c`,
`rleToString`); every character is printable ASCII (`0` to `o`). A pixel is in the mask wherever the brush touched it (its
painted alpha not zero), the rule version 3 published for its PNG masks, so the migration from version 3 drops no pixel.

The picture is laid over the row's box: its pixel (row r, column c) covers the item's region from
(`x` + c · `width` / `mask_width`, `y` + r · `height` / `mask_height`), one `width` / `mask_width` by
`height` / `mask_height` wide. The brush paints a picture the size of its box, so the two agree, until a person moves or
resizes the box, which moves or scales the mask and changes none of its pixels; the mask's own size is therefore its
own columns and never read off the box.

It is a string because COCO's own form of a mask's counts is one: COCO's JSON keeps them as text and
`pycocotools.mask.decode` takes them as a `str`, so a cell goes to it as it is. A second reason, measured: as `binary` the
column breaks the Hugging Face `datasets` Lance loader (5.2.0), which an export's card names; it reads the first row of
every binary column and fails where that row is null, as it is here on every row but a mask's.

What it costs against the PNG `data:` URL version 3 held (generated masks, as the demo corpus holds no painted one;
measured 2026-12-09):

| masks | PNG URL, bytes (mean / median / p95) | run lengths, bytes (mean / median / p95) | share |
| --- | --- | --- | --- |
| 500 strokes at the brush's default radius (20) on a 900 × 1200 page, boxes 495 × 620 on average | 11,327 / 11,222 / 21,662 | 1,486 / 1,298 / 3,293 | 13 % |
| 300 strokes at radius 4, 8 and 12 | 9,898 / 9,364 / 19,854 | 1,307 / 1,116 / 3,173 | 13 % |
| 748 blobs of 48 × 48 (`scripts/readings/stress_items.py`, seed 51) | 354 / 354 / 402 | 93 / 92 / 125 | 26 % |

A 4,096 × 4,096 page brushed with a large region and 400 blobs is about 79 KB (1.32 MB as a PNG URL); the worst case, a
checkerboard, is a byte a pixel. A draft holds a mask to 4 MiB.

### Time

A label's time is a whole number of its media's own units, counted from 0 at the media's start: on a film a **frame**
at the film's frame rate, on a recording a **sample** at its sample rate. Its time base says what one unit lasts,
`time_base_num`/`time_base_den` seconds (FFmpeg's `AVRational`: 1/25 for a 25 fps film, 1001/30000 for NTSC, 1/48000
for a 48 kHz recording), so the moment a unit begins is `time_start * time_base_num / time_base_den` seconds, best
computed in integers or `fractions.Fraction`:

```python
from fractions import Fraction

seconds = Fraction(row["time_start"] * row["time_base_num"], row["time_base_den"])
```

Why whole units: a float second cannot name every frame. Frame 269,999 of a 25 fps film (2 h 59 min 59.96 s) as a
float32 second is 10799.9599609375, which multiplied back by 25 is frame 269,998 (measured with numpy, 2026-12-09); a
recording's sample 518,399,999 at 48 kHz comes back as 518,400,000. A label must read back as the frame or sample it
was put on through every save, publish and export, so the unit is stored, and the base beside it.

The time base rides every row rather than the table's metadata because one published table holds items of many
media: a 25 fps film, an NTSC one and a 16 kHz recording publish into the same table, and each row says its own. Every
row of one item names the same base, its item's.

An item's time base is its dataset's to declare, as data in its documents table: two int32 columns the descriptor's
`document.time_base` names (`{"num": "<column>", "den": "<column>"}`, `workbench.lancekit.descriptor.TimeBaseColumns`),
written by the pipeline that made the dataset, which read it from the media (one over a film's average frame rate, one
over a recording's sample rate). A writer's stamp names the two columns, or a person describing the dataset does: the
describe form offers the documents table's int32 column pairs (a pair named `<stem>_num` and `<stem>_den` filled in),
and says, where the table holds none, that its pipeline must add them. The annotator reads it with the item, as the person, and keeps it on the task
(`annotator.item_time`); a client states only units, and the annotator stamps the item's base on every timed row it
keeps, so a publish writes it whatever a client sent. A save, an import or a send's prediction that states another
base is refused (422, `about:blank#foreign-time-base`), and a time on an item whose dataset declares no base is
refused (422, `about:blank#undeclared-time-base`): its dataset must declare one first. For a film of variable frame
rate the average names frame `n` at `n` times the base only approximately; the frame's number is what identifies it.

A label kept in label format 1's float seconds was moved to microseconds (time base 1/1000000) by the annotator's
schema migration, where it was placed in time (a recording's region, a film's drawn shape); every other row lost its
time. It is read in its item's base, at the unit whose start is nearest, wherever that base is first known: the canvas's
read, a save, an import, or the publish, which reads it as the publisher for an item no door has read since.

### Class

A label's class, `label`, is a dictionary-encoded string: Arrow's `dictionary<values=string, indices=int32>`, which
Lance names `dict:string:int32:false` (Sjöbod's `lance_docs`, `lance/format/table/schema.md` § Dictionary Type). Each
class name is held once and each row holds its index into the names, and every reader reads names: `to_pylist()` gives
the class's name, `datasets` a string, and a filter names the class as text (`filter="label = 'ship'"`). Nothing else
maps an index to a class, so there is no mapping to lose. A label with no class holds the name `''`, and a `none` row
holds null.

Each version a publish wrote carries the dictionary of its own batch's classes, so a table published in several batches
reads back as one chunk per batch, each with its own dictionary and each row its own name; a reader that wants one index
space for the whole column unifies them (`table.unify_dictionaries()`, or `combine_chunks()`), and a reader that compares
names needs nothing. Lance keeps the type through every insert and compaction (measured on pylance 15.0.0 with pyarrow
25.0.0, 2026-12-09, through a lance-namespace directory catalog's doors). What becomes of a batch of plain strings is the
writer's door's: Lance's own append and the directory catalog's insert refuse it (`Append with different schema`), while
Sjöbod's `InsertIntoTable` casts a batch to the table's schema before it writes, so there the batch is stored as the
column's dictionary (`services/catalog/src/catalog/services/tables/writes.py` in Sjöbod).

What it costs: nothing on disk, where Lance dictionary-encodes a repeated string by itself (100,000 rows of 20 classes:
264,568 bytes of data files against 264,549 for plain strings, reading the column in 1.3 ms either way), and a fifth of
the Arrow a reader holds in memory or receives (405 KB against 1,970 KB). And one thing it gives up: Lance builds no
scalar or full-text index on a dictionary column (BITMAP, BTREE and INVERTED are each refused, measured on pylance 15.0.0,
2026-12-09), so a filter on `label` scans the column rather than an index; at a published table's sizes that scan is the
1.3 ms read above. The draft inside the workbench keeps the name on each shape.

### Classes under classes

A project's class can stand under another ("Private letter" under "Letter", at most five levels), and `label` names the
one class the label was given. `label_path` holds the whole way to it, `['Letter', 'Private letter']`, so one filter
reads a class with everything under it, at any level:

```python
letters = ds.to_table(filter="array_has(label_path, 'Letter')")
```

`tests/deploy/test_a_published_table_is_read_with_stock_pylance.py` runs this on a table published through the lakehouse's
doors. A class under no other has a path of itself alone, so the filter asks the same of every project. A class name is
one class of its project wherever it stands, so a name in a path is never two classes.

The table's metadata holds the project's classes too, `annotation.classes`: a JSON list in the project's order, each
`{"name", "parent", "group", "colour"}`, `parent` null at the top, `group` true for a class that only holds the ones under
it and labels nothing, and `colour` null where the project set none.

The publish builds no index. A reader that asks this often of a large table of its own can build one, which Lance answers
the filter from exactly (Sjöbod's `lance_docs`, `lance/format/index/scalar/label_list.md`; on pylance 15.0.0 the plan of
this filter became a `ScalarIndexQuery` on it and answered the same rows, measured on 200,000 rows, 2026-12-26):

```python
ds.create_scalar_index("label_path", "LABEL_LIST")
```

**Text spans** (`shape_type` `text`): a row with `text` and no `parent_id` is a line or an item's own text; a span is a
row whose `parent_id` names that row's `annotation_id`, with `char_start` and `char_end` the span's offsets into its
`text` in Unicode code points, the end exclusive. A tag on a whole item is a `tag` row with its `label`.

## Reading it

In the workbench, a dataset's Player shows them on the items they were made on (its Labels control), read as the person:
the tables come from the lakehouse's lineage and from the annotator, which knows of those no lineage has (a dataset outside
the lakehouse, an item sent with no version of its table). A table counts as labels by its schema metadata alone, so one
renamed is still found; one of a later format, or without a column its format has, is named with why and not drawn. An
item's rows are those whose `item_dataset` is the dataset, whose `item_keys` hold its key and whose `item_table` is the table
it is a row of, since one key in two tables of a dataset is two items; a row that names no table is of the dataset's default
search's.

`scripts/read_published.py` reads a published table with stock pylance, signed in as a person:

```bash
uv run python -m scripts.read_published --catalog http://localhost:8080/api/catalog \
    --table 'annotations$acme$<table>' --issuer http://localhost:8080/dex --out labels.parquet
```

It signs in by the authorization code grant with PKCE on the public client `workbench-reader` (`deploy/dex-client.yaml`),
redirected to `http://127.0.0.1:8765/callback`, asking for `federated:id` and the lakehouse's audience (`--audience-scope`
replaces both for another issuer); connects with
`lance_namespace.connect("rest", ...)`; and opens the table with `lance.dataset(namespace_client=..., table_id=...)`,
saying whether it is whole.

**Where the store is reached.** pylance merges a reader's own `storage_options` under the ones the catalog vends, the
vended taking precedence, and the lakehouse vends the store's endpoint in them; so a reader reaches the store at the
address the catalog vends, whatever it passes. On the development estate that is the store's NodePort on the node's own
address (Sjöbod's `DEV_VENDED_ENDPOINT`, `http://<node InternalIP>:30900`): read on the node's host, or from a machine that
routes to that address. A `kubectl port-forward` of the store to a laptop's loopback is not used, since the vended
address replaces it.

A reader needs `reader` on their organisation's namespace (§ Who reads it).

## Exports

Besides the lakehouse, a project's accepted labels can be exported to an S3 location the workbench was granted (ADR
0039), from the project's Publish screen: a manager names a target, a publisher exports to it once the project is frozen.
The rows are the ones above, column for column, `label_path` and `annotation.classes` among them; `publish_id` and `published_at` are the export's own.

- **`lance`**: a Lance table, `<location>/<name>_<export id, 12>.lance`, `<name>` the project's slug reduced to
  lowercase letters, digits and hyphens.
- **`huggingface`**: a folder `<location>/<name>_<export id, 12>/` in the Hugging Face dataset layout: `data/train.lance`
  (the table) and a dataset card `README.md`, written once the table holds every row, so a folder with a card is whole.

A training script loads a `huggingface` export from the store with the store's credentials and address in its
environment (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_ENDPOINT_URL`, `AWS_REGION`, and
`AWS_ALLOW_HTTP=true` for an `http://` store):

```python
from datasets import load_dataset

train = load_dataset("lance", data_files={"train": "s3://<bucket>/<prefix>/<folder>/data/train.lance/**"}, split="train", streaming=True)
```

Measured with `datasets` 5.2.0 and pylance 15.0.0 against RustFS 1.0.3 (2026-12-03): from S3 only the streaming load
reads a Lance table (the other fetches each of its files alone and reads none as a table), and the path ends `/**` (a
bare directory matches no file). A copy of the folder on disk loads with `load_dataset("<folder>", split="train")`, by
its card. The card names `label_path` as a column like any other; the project's classes with their colours are in the
table's metadata, which is read with Lance (`lance.dataset(...).schema.metadata`). `services/annotator/tests/test_exports.py` loads every export this way.

A location outside the deployment's grant (`ANNOTATOR_EXPORT_GRANTS`) is refused before anything is written, and one the
store refuses ends the export in the same words: "The workbench may not write to <location>. …". The project read's
`exports` (`{"store": …, "grants": [...]}`) says whether this deployment exports and where; the publish screen offers a
target only under a granted location, and with no store (`ANNOTATOR_EXPORT_STORE_URL` unset) it offers none. As with a
publish, a project is exported only once every item is accepted or skipped; the door refuses before it records an export.
**Pushing to the Hugging Face
Hub is out of scope**: the workbench writes only to the platform's object store, and a person publishes a folder to the
Hub with their own token if they choose.
