# Design: the data path from a Lance table to the browser, columnar end to end

Status: design; §5 is built by WB-156 (issue #76), §6 by WB-157 (issue #77), §7 by WB-158 (issue #78), §8 (find, then
fetch) by WB-159 (issue #79) for the atlas's points and a recording's rows, §9 (what each replica keeps of its own) by
WB-169 (issue #89), §10 (what an answer says it read) by WB-229 (issue #150), §11 (a person's own question) by WB-231
(issue #152), WB-204 (issue #124) and WB-232 (issue #153).

## What this rests on

A trace of the workbench at `ea01e1fc` and Sjöbod at `00c2efcb1` (2026-12-04), read from the code with `file:line` at
every hop, set beside Rerun's data model, chunk store and viewer (studied at `d9d5bd64`, the same studies
`docs/design/renderer.md` rests on). Nothing in §1 to §4 was measured at run time: every "is this what happens now" answer
is from the code, and line numbers are those of the commits above. Where a citation names Sjöbod, the path is in Sjöbod's
repository, with `lance_docs/` its vendored Lance documentation.

Path shorthands inside the workbench: `pkg/` is `packages/workbench/src/workbench/`, `viewer/` is
`services/viewer/src/viewer/`, `search/` is `services/search/src/search/`, `annotator/` is
`services/annotator/src/annotator/`, `app/` is `frontend/app/src/lib/`, `xapi/` is
`frontend/packages/explorer-api/src/`.

## 0. Summary

1. The server reads and the browser renders, but the path was columnar in three places only: the atlas's points, a plain
   table's derived atlas, and a task's labels. Everywhere else a `pa.Table` became Python dicts (`to_pylist`) and then
   JSON; search hits and the lasso went Arrow, dicts, Arrow again, with their types lost. Nothing streamed record
   batches.
2. The browser has no columnar store: a per-arguments map of decoded values, no eviction and no memory budget.
3. The three ways a source is reached already meet at one seam on the server, `connect_source` (`pkg/sources.py`): Sjöbod
   through its REST door on vended credentials, any lance-namespace or S3 through `ConfinedNamespace` on declared storage
   options, a local `.lance` through a directory namespace. Above that seam nothing knows which kind it is.
4. The browser reading the store itself (option B) fails on four independent facts: no Lance reader for browsers, a CSP
   that forbids WebAssembly and cross-origin fetches, a store with no route and no CORS for a browser, and an STS key in
   the page that is not sender-bound.
5. Recommendation: one flow, three connectors. The server stays the only thing that speaks Lance and holds a store
   credential; its answers become columnar (option A done properly, §5), then split into find and fetch (option C),
   with one chunk store in the browser that every visualizer reads.

## 1. The path, traced

### 1.0 What every request shares

| Hop | What moves | Form | Where |
|---|---|---|---|
| Browser → issuer | PKCE sign-in; tokens kept in memory; a non-extractable P-256 DPoP key where the issuer offers DPoP | OIDC | `app/auth.svelte.ts` |
| Browser → a service | `Authorization: DPoP <token>` and a `dpop` proof per request (or `Bearer` where the issuer binds none), only to the app's own origin | headers | `app/api/client.ts`, `app/auth.svelte.ts` |
| Service door | token and proof verified on every request (htm, htu, ath, `cnf.jkt`, jti replay across every replica) | | `pkg/governed/deps.py`, `pkg/governed/dpop.py`, `pkg/governed/proof_records.py` |
| Service → source gate | for a source the workbench decides (every non-sjobod source, and Sjöbod read as the service): OpenFGA `can_read` on `source:<name>` | check | `pkg/media/source_gate.py`, `pkg/sources.py` |

The browser calls three same-origin bases only, `viewer`, `search`, `annotator` (`app/config.ts`), plus `/config.json`
and the issuer. The CSP is `connect-src 'self'`, `media-src 'self'`, `img-src 'self' data: blob:`,
`worker-src 'self' blob:`, `script-src 'self'` with no `unsafe-eval` and no `wasm-unsafe-eval`
(`frontend/app/vite.config.ts`).

### 1.1 From a declared source to an open Lance table (server side, all three kinds)

1. **Git → the service.** `WORKBENCH_SOURCES_FILE` (the chart's `sources`; locally `scripts/local-sources.json`) →
   `Sources.read` (`pkg/sources.py`). Three kinds, one union: `SjobodSource`, `NamespaceSource`, `TablesSource`. No source
   can name a credential: storage options and namespace properties are an allow-list (`pkg/source_keys.py`).
2. **The one seam, `connect_source`** (`pkg/sources.py`), reached through `connect_as`, which first enforces the gate.

   | Kind | What it builds | Credential to the catalog | Credential to the store |
   |---|---|---|---|
   | **(a) sjobod** by `uri` | pylance `RestNamespace` with a context provider (`pkg/lancekit/catalog.py`), each call bounded to 30 s | the person's token (forwarded when it names the lakehouse audience and is not DPoP-bound, or exchanged by RFC 8693: `pkg/governed/deps.py`, `pkg/governed/token_exchange.py`), or the pod's projected ServiceAccount token read at each call | **vended by sjobod**: DescribeTable's `storage_options` carry an STS session (AssumeRoleWithWebIdentity as the catalog, an inline session policy on the table's prefix, 900 s; read or write tier by OpenFGA: Sjöbod's `services/catalog/src/catalog/core/vending.py`, door `services/catalog/src/catalog/api/v1/endpoints/tables.py`) |
   | **(b) S3 or any namespace** | `lance_namespace.connect(impl, properties)` wrapped in `ConfinedNamespace` | none (no token is ever sent to a non-sjobod source) | the source's declared `storage` only: `ConfinedNamespace.describe_table` asks the inner catalog with `vend_credentials=False`, refuses a location outside the declared roots and replaces the answer's `storage_options` (`pkg/lancekit/confined.py`); the secret half is the pod's own web-identity token file |
   | **(c) local** (`tables`, a `dir` namespace, or Sjöbod's `dir` stand-in) | `lance_namespace.connect("dir", {root, manifest_enabled: false, dir_listing_enabled: true})`, confined to one table where the source is a single `.lance` | none | none (the filesystem; ADR 0037 says who is trusted) |

3. **The open.** `DatasetRegistry.get` (`pkg/lancekit/registry.py`) → `lance.dataset(namespace_client=client,
   table_id=[…], session=…)`, then `require_bases_declared` (`pkg/sources.py`). Every open of a source is
   made on its one session, whoever's it is, on a namespace client whose id is its own (§6, "What people share"). An open
   is reused until 60 s before its vended credential expires, or 300 s where none expires, per caller
   principal, never per token; once a request it is moved to the table's latest version and checked to be the same table (§6).
4. **Lance → the store.** Lance's own Rust I/O reads manifests, fragments and blob ranges on the vended or declared
   options; the result reaches Python as a `pa.Table`. No raw S3 client exists in the viewer or search.

For every kind the store credential is held by the service process (for at most 900 s on Sjöbod) and never by the browser.
`make local` runs all three kinds with sign-in off, no REST catalog and no vending.

### 1.2 A row of a plain table → pixels (the Rows panel)

1. Browser → viewer `GET /api/datasets/{id}/tables/{t}/rows` (`viewer/api/v1/endpoints/datasets.py`), DPoP.
2. Viewer → Lance: `ds.to_table(columns=projection, offset, limit, with_row_id=True)` with every text cell cut and every
   binary cell dropped in the projection (`viewer/services/plain_rows.py`). Arrow.
3. The columnar path ended there: `.to_pylist()` on the same line, then `cell()` built JSON values one cell at a time,
   a Pydantic `RowsPage`, JSON on the wire.
4. Browser: `readJSON` and valibot (`app/api/client.ts`; `tableRows`, `app/api/datasets.api.ts`) → JS objects in the
   reads map (`app/reads.svelte.ts`) → DOM table.

Form end to end: Arrow → Python objects → JSON → JS objects → DOM, two conversions, both per cell. Documents, browse
rows, topics, diarization, doc-chunks, alignments, the knowledge graph and every derived graph and tree used the same
shape (`viewer/api/v1/endpoints/browse.py`, `system.py`, `topics.py`, `diarization.py`, `chunks.py`, `graph.py`,
`viewer/services/derived_views.py`).

### 1.3 Search hits → the Results panel

1. Browser → search `GET|POST /api/search` (`search/api/v1/router.py`), DPoP.
2. Search → lancedb: FTS, hybrid and nearest queries, each ended with `.to_list()` or `.to_pylist()`
   (`search/services/service.py`, `pkg/lancekit/nearest.py`). Fusion and post-processing ran on dicts.
3. Dicts → `arrow_rows_response` (`pkg/arrow_rows.py`): a schema re-derived from JSON-mode dicts, every number float64
   and every nested value a JSON string. An Arrow IPC stream, buffered.
4. Browser: `tableFromIPC`, then a loop over every row and field into a JS object per row, `JSON.parse` on the columns
   listed as JSON, valibot (`xapi/api.ts`) → `Row[]` → DOM.

Form: Arrow → dicts → Arrow (types lost) → IPC → Arrow → JS objects. The wire was Arrow in name only. The atlas lasso
(`POST /api/atlas/chunks`, `viewer/api/v1/endpoints/atlas.py`) had the same shape.

### 1.4 The atlas's points → TypeGPU (the path that is already Rerun's idea)

1. Browser → viewer `GET /api/atlas/points`, DPoP: the space's manifest, one Arrow row per chunk, planned from the
   table's fragment metadata with no row read (§8); a space past what a page reads whole then `GET /api/atlas/sample`
   (§8.9); then `GET /api/atlas/points/{chunk}` for each chunk the view wants (`app/api/atlas.api.ts`, `xapi/chunks.ts`).
2. Viewer → Lance: one fragment's run of rows a chunk, `fragment.scanner(columns, offset, limit, with_row_id=True)`
   (`lance_atlas.chunks`); rows with no `x` or no `y` are left out of the chunk (`lance_atlas.points`).
3. Arrow → Arrow: x and y each become float16 where that moves no point of the chunk by more than a 2,048th of its extent,
   else float32 (metres of a national grid, the degrees within one town); categorical channels dictionary-encoded, the
   per-document file names in schema metadata. `encode_arrow_stream` writes one IPC stream a chunk (`pkg/arrow_ipc.py`).
4. Wire: `application/vnd.apache.arrow.stream`. The manifest: ETag of (dataset, space, table version),
   `Cache-Control: private, no-cache`, 304 on a match. A chunk: `private, max-age=31536000, immutable`. Both kept
   server-side in the pod's one answer store with single-flight (§6).
5. Browser decode: each chunk is an entry of the page's store under its id; `AtlasAssembly` (`xapi/api.ts`) writes its
   points into arrays sized to the manifest's rows, at the chunk's place in the manifest's order, or, past what a page
   reads whole, after the sample in an arena of bounded size (§8.9).
6. Browser → GPU (`frontend/packages/atlas/src/gpu-scatter.svelte`): positions interleaved as float32, colours expanded to RGBA, state
   padded, each through `writeBytes`, a raw `device.queue.writeBuffer` (`app/gpu/webgpu.ts`).
7. Thumbnails: signed media links in batches of 48 (a chunk's frame thumbnail where the dataset declares one, §1.6), `createImageBitmap(blob, {resizeWidth: 128})`, copied into one
   128×128×256 `texture_2d_array`, an LRU of tiles (`frontend/packages/atlas/src/atlas-thumb-loader.ts`, `atlas-thumb-layer.ts`).

Form: Arrow (Lance) → Arrow (wire) → typed-array views → one repack → GPU: "columns in, memcpy out", a chunk at a time;
a new table version refetches only the chunks of the fragments it changed (§8).

### 1.5 Graph and tree

1. Viewer: the knowledge graph reads the tables its description names (`graph`: node types and relationships,
   `workbench.lancekit.descriptor.GraphBinding`), through `ds.take` over an evenly spaced sample past
   `STRUCTURE_ROWS` rows each, all within one deadline and one bound of values together (the most one kept answer takes, §6), in
   one of the derived build slots, into an integer-numbered structure (`viewer/services/dataset_graph.py`), its status saying what
   the read left out (`cut`), and answered `{nodes, edges}` as JSON; a plain table's graph and tree are `ds.take` over an
   evenly spaced sample, then `to_pylist`, then strict JSON (`viewer/services/derived_views.py`).
2. Browser: JSON → per-node JS objects for d3-force → `Float32Array` x, y, size and a `Uint32Array` of edge pairs
   (`app/graph/force-layout.ts`) → re-packed per attribute → `writeBytes` (`app/graph/gpu-graph.svelte`).
3. Tree: JSON → DOM/SVG treemap (no GPU).

### 1.6 A media file → pixels

1. Browser → viewer `POST /api/signed-media` (DPoP), batched per microtask and per dataset, 200 a batch
   (`app/api/media-links.svelte.ts`, `app/api/media.api.ts`).
2. Viewer: resolves each cell by the person's own read (`viewer/api/v1/endpoints/signed_media.py`), builds
   `{source, reader, table, version, row, column, mime, exp}` and has OpenBao's transit key sign it, ed25519, the private
   key never leaving the store (`viewer/services/signed_media.py`); 300 s by default.
   A batch the viewer did not answer is asked again by the app (`app/api/client.ts`: a dropped connection or a gateway's
   answer, 3 times over 5.5 s), then by the loader while an item of it has no link (after 10, 20 and 40 s); a refusal
   stands.
   A tile asks for a page by the role `frame_thumbnail` where its dataset declares one (`frames.thumbnail`), signed as the
   thumbnail's cell, or as the frame's where the row holds none: one scan by the item's key says which, reading the
   thumbnail's own bytes with it where the column is plain `binary`. Lance names thumbnails as what inline binary is for
   (`lance_docs/lance/guide/blob.md` § When to Use a Blob Column vs. Inline Binary).
3. Browser holds only `{url, expiresAt, renewAt}` per key; it never holds bytes or a store address.
4. `<img>`/`<video>`/`fetch` → viewer `GET /api/signed-media/{token}`: no bearer; the signature verified against the
   key's public versions, OpenFGA asked again for the reader the link names, and the cell read as the viewer's own
   ServiceAccount at the signed version; 1 MiB chunks, Range → 206, a strong ETag, `private, immutable`, sandboxed. Of a
   blob the table holds, the first range asks the store three things in a row (the cell's descriptor, Lance's take of it,
   the bytes) and every later one for the bytes alone: the viewer keeps the cell's handle beside its own open of the table
   (`ServiceReads`, 512 of them), as Lance says to (`lance_docs/lance/guide/blob.md` § Read through handles you already
   hold). The checks above are made at every range all the same (`docs/PERFORMANCE.md` § A film read in ranges). An
   external object "can change independently of table versions" (`lance_docs/lance/guide/blob.md`), so it is answered
   `private, no-cache` under a tag of the file as it stands (its inode, length and time of writing; none where a store
   tells nothing of the object), and a range asked under another tag (`If-Range`) by the whole of it.

**What the datasets page's covers cost.** A cover asks nothing of a source the list has not opened for its summary, and
nothing at all of a dataset whose descriptor declares no thumbnail: a plain table's cover is its tables' row counts, any
other's a drawing of its kind, both from the summary. For one that declares thumbnails (`ListedFacts.shown.pictures_by`,
`viewer/api/v1/endpoints/datasets.py`), once its card comes within 300 px of the window, at most four datasets at a time
(`coverDocuments`, `app/api/datasets.api.ts`): one `GET /api/documents` of three rows (the display columns, the count
answered from the manifest, kept in the answer budget by version like any page of documents), one `POST
/api/signed-media` of three items (one lookup by key each, on the caller's open), and three thumbnails the browser loads,
one whose bytes did not come at most three times more (after 1, 4 and 12 s, `app/picture-tries.svelte.ts`).
On a lakehouse the first thumbnail of a table is the viewer's own first open of it at that version (§1.6 step 4), reused
by every one after. In the list mode no cover is drawn and none of this is asked. A project's lists ask the same way for
the pictures of their page of items alone, each once its row nears the window, batched into one signing a dataset.

An image: signed URL → `<img>` → `createImageBitmap` → a texture. A video: a hidden `<video>` (Range requests to the
viewer) → each presented frame copied to a texture. Audio's waveform: `derive`, asked by the viewer for the one cell on a
signed link, streams the blob through PyAV and reduces it to three bytes a bucket (`derive/peaks.py`, ADR 0043), answered to the viewer as JSON with the bytes
base64-encoded in `levels`; the viewer answers the browser one Arrow row whose `levels` is a `binary` cell (§5), which
the app copies once into the texels of the strip's one texture, every coarser level after them
(`packages/timeline/src/waveform/peaks.ts`).

### 1.7 A label: Postgres → Arrow → the canvas → a save back

1. Browser → annotator `GET /api/annotations/<unit key>?project=&task=&dataset=` (DPoP).
2. Annotator: the unit's access checks (`annotator/annotations/access.py`), then the task's draft, one JSONB document per
   task.
3. JSONB → Arrow: `wire_table` (`annotator/annotations/work.py`; schema `annotator/annotations/schema.py`): float32
   geometry and time, `polygon list<float32>`, `char_start/char_end int32`, two bools, two JSON columns, two timestamps,
   and twelve plain string columns including `shape_type, status, label, group, source` and `mask` (a mask's run lengths, with `mask_height` and `mask_width` int32
   beside it, label format 4).
4. Wire: one Arrow IPC stream, `Cache-Control: no-store`, the draft's revision in `X-Annotations-Version`.
5. Browser: `tableFromIPC` → kept as an Arrow `Table` on the controller (`app/canvas/controller.svelte.ts`).
6. A save is a JSON delta under `base_version` into one transaction under the task's row lock; `pg_notify` in the same
   transaction; live updates name ids, never the change (ADR 0040).
7. Publish, the only write into a lakehouse, sends `CreateTable` then `InsertIntoTable` with an Arrow IPC stream body
   built from the drafts, each batch under its own `Idempotency-Key`, as the annotator's ServiceAccount.

The workbench consumes no lakehouse event (ADR 0025).

### 1.8 Where the path matched Rerun's columnar idea, and where it broke it

| Hop | Matches | Breaks |
|---|---|---|
| Store → service | Lance → `pa.Table`, in process, on every door | |
| Service → wire | atlas points, derived atlas, annotations: Arrow IPC straight from a table | every other door: `to_pylist` → JSON. Search and lasso: Arrow → dicts → Arrow with float64 and JSON-string columns |
| Wire | | nothing is streamed; one buffered body per answer; no batch boundary a client could cache or evict by |
| Browser decode | atlas: `toArray()` views; labels: the `Table` is kept | search hits and lasso: an object per row; labels: per-vertex polygon reads, string columns undictionaried |
| Browser store | versions are in cache keys (ETag, `version=` in derived reads) | no columnar store, no chunk identity, no budget, no eviction; each panel holds its own copy |
| Store → GPU | atlas: one repack, raw `writeBuffer`; rects and graph: typed arrays | labels were drawn through pixi `Graphics`, and the time strip rebuilt all its rectangles each draw (both since drawn on TypeGPU: `docs/design/renderer.md`, #66 to #71) |
| Edits | the label table is immutable and appended to; the save is a delta under a revision | an append re-caches the whole table; a saved table is re-read whole |
| Updates | labels: an event names an id and a revision, the client re-reads | lakehouse data: none |

## 2. Reaching data: the options

Each option is judged on the four facts (**G** GitOps, **C** cloud native, **L** Lance-idiomatic, **Z** zero trust,
where Z means no secret in the browser beyond the person's own short-lived token, and every credential scoped and
short-lived) and on performance.

### Option A. The server reads, the browser renders (Arrow IPC)

**Was this what happened?** In outline yes, in substance for three doors only (§1.8): 3 answers were Arrow built from a
table (atlas points, derived atlas, annotations); 2 Arrow rebuilt from dicts (search, lasso); about 25 JSON through
`to_pylist`; none streamed; none used `to_batches` or a `RecordBatchStreamWriter`; the browser used no
`RecordBatchReader` and had no store.

**A done properly, as a flow:**

1. Browser → viewer or search `GET …`, DPoP. One generic columnar door per table ("these columns, this
   filter/order/limit or these rowids, at this version") beside the few doors that compute something (atlas
   projection, peaks, graph).
2. Service → `connect_source` → Lance scanner → `to_batches()` (the scanner yields record batches: Sjöbod's
   `lance_docs/lance/guide/read_and_write.md`).
3. Service → wire: each batch into one IPC stream; strings that are categories dictionary-encoded; the schema's
   metadata carrying what the answer is about; peaks as a binary column. No `to_pylist`.
4. Browser: a `RecordBatchReader` → batches into a small columnar store keyed by
   `(dataset, table, version, column set, query)` → each visualizer takes typed-array views → `queue.writeBuffer`.
5. Media stays exactly as it is (signed, same-origin, streamed by the viewer).

| | Sjöbod (a) | S3 / namespace (b) | local (c) |
|---|---|---|---|
| What changes | nothing behind `connect_source` | nothing | nothing |
| Auth | the person's token or its exchange to Sjöbod; vended STS stays in the pod | the workbench's OpenFGA and the pod's identity | as (b), or sign-in off locally |

- **Caching**: server answer caches stay version-keyed; a browser store keyed by version; ETag on version as the atlas
  does. Whole-answer granularity: a new table version refetches everything.
- **Live**: labels as they are. Data: on focus, re-ask the version; no events.
- **Memory**: a budget is possible (Arrow buffer bytes per entry, LRU), but the unit of eviction is a whole answer.
- **Writes**: unchanged (JSON delta → Postgres → publish through Sjöbod's doors).
- **G** met (doors are code the chart deploys). **C** met. **L** met: Lance is read by Lance, through the namespace
  door. **Z** met: the browser holds only its token; a media link is one cell for 5 minutes.
- **Performance**: removes two per-cell conversions on every list door and the double conversion in search. The
  renderer draft's bench (JavaScriptCore) puts bulk Arrow reads at 15–35× per-value reads, but at 5,000 rows the absolute
  saving is a few milliseconds: the gain is at 100,000 rows and in memory, not at a 50-row page.
- **Cost**: small and incremental; each door converts on its own. It does not give the browser a way to hold part of
  something large.

### Option B. The browser reads object storage itself, on credentials the catalog vends

Not possible, for four independent reasons: no Lance reader for browsers (Sjöbod's `lance_docs/` names no WebAssembly or
browser target, and Sjöbod writes data storage version 2.2); the app's CSP forbids both a store origin (`connect-src
'self'`) and WebAssembly (no `wasm-unsafe-eval`); Sjöbod's store has no route and no CORS for a browser, and the catalog no
CORS middleware; and for sources (b) and (c) there is nothing to vend. On zero trust, an STS secret key in the page is a
second secret that is not sender-bound (the app binds its token to a non-extractable key with DPoP), a revoked grant keeps
working until the key expires, and the audit moves to the store's access log. Verdict: no, and an ADR says so.

### Option C. A chunk protocol over Lance (find, then fetch)

A chunk is one Arrow record batch identified by content it cannot outlive: `hash(source, table location, fragment id,
row range, column set, encoding revision)`. A Lance fragment's data files are immutable, so the id is stable across
table versions: an append adds fragments and changes no chunk; a delete, an update or a compaction gives the touched
fragments new ids. A selection that does not follow storage order (search hits, a lasso) is a selection chunk,
`hash(table version, sorted rowids, column set)`, served by `take`. `find` answers a small Arrow manifest of chunks;
`fetch` answers one record batch per chunk, `immutable`; the browser's store holds chunks as virtual (known) or physical
(loaded), answers latest-at and range queries locally, and evicts physical chunks under one byte budget. Every fetch
passes the same door as a read does now; the chunk id grants nothing. Writes stay as they are: a task's labels are one
layer (a chunk per revision). **G**, **C**, **L** (fragments, versions, `take`) and **Z** met; the only option that makes
"larger than memory" possible, and the largest to build.

### Option D. Local files

D1, the same viewer on a local Lance directory, exists (`make local`): option A or C with another connector. D2, the page
opening a file itself, works under the CSP only for Arrow IPC (arrow-js) and Parquet through a pure-JavaScript reader,
not for Lance and not for local video or audio (`media-src 'self'`); a dropped file is marked in no git declaration, so it
can be explored and not labelled (ADR 0005).

## 3. The four facts, side by side

| | G | C | L | Z | Performance |
|---|---|---|---|---|---|
| A done properly | met | met | met | met | fewer conversions; whole-answer granularity |
| B browser reads the store | needs undeclared platform state | met | **broken** (no Lance reader) | **broken** (unbound second secret, revocation lag) | unknown; client-side decode and no index engine |
| C chunk protocol | met | met | met (fragments, versions, take) | met | partial loads, immutable caching, bounded memory; more requests |
| D1 viewer on a local path | met | n/a locally | met | met (ADR 0037) | as A or C |
| D2 page opens a file | broken for labelling (ADR 0005) | n/a | n/a (not Lance) | met | best, for Arrow and Parquet only |

## 4. The recommended shape

**One flow, three connectors, the server as the only Lance reader, a chunk store in the browser.**

```
 (a) Sjöbod ── REST namespace door ── vended STS (900 s, in the pod) ─┐
 (b) S3 / any namespace ── ConfinedNamespace ── pod identity ───────┼─ connect_source ─ Lance (pylance)
 (c) local .lance / dir ── directory namespace ── filesystem ───────┘        │  fragments, versions, take
                                                                             ▼
                                              viewer / search  ── find: chunk manifest (Arrow)
                                              (the only store     fetch: one record batch per chunk (Arrow IPC, immutable)
                                               credential holder)  media: signed same-origin link → bytes (Range)
                                                                             │  DPoP on every request; link for <img>/<video>
                                                                             ▼
 annotator ── labels: chunk per (task, revision) (Arrow) ──────►  BROWSER CHUNK STORE  (CPU, Arrow buffers, budgeted)
     ▲   └─ SSE: "task t is at revision n"                          virtual/physical chunks · indexes per item+time
     │                                                              latest-at / range · layers: base + labels + local delta
     └── save: JSON delta under base_version ◄── edits                        │  typed-array views, one pack
     │                                                                       ▼
     └── publish: Arrow IPC stream → Sjöbod CreateTable/Insert        VISUALIZERS → GPU buffers on ONE device
                                                                    (atlas, graph, timeline, labels scene, image)
 (D2, later) dropped Arrow/Parquet file ─────────────────────────►  same store, explore only
```

1. **Sjöbod (a).** Browser → viewer (DPoP) → Sjöbod's namespace door as the person (or the service where the source says
   so) → a vended read credential held by the viewer for at most 900 s → Lance → chunks. Media through signed links
   read as the viewer's ServiceAccount. Labels to the annotator; publish through Sjöbod's write doors as the annotator's
   ServiceAccount. Nothing changes in Sjöbod.
2. **S3 or another namespace (b).** The same, with `ConfinedNamespace` and the pod's web identity in place of vending,
   and the workbench's OpenFGA in place of Sjöbod's decision.
3. **Local (c).** The same viewer on a directory namespace (D1).

What is shared: everything above `connect_source` on the server, and everything from the chunk store down in the
browser. What differs per kind is one function and which authority answers "may this person read".

- **The browser's columnar store** sits between the fetch seam and the visualizers, as one module. It holds Arrow record
  batches, owns the memory budget, the indexes and the eviction order, and is the only thing a visualizer asks. It lives
  in the page's memory only: a persisted copy of governed data would outlive the session and the grant.
- **GPU buffers** sit below the visualizers on one device, each derived from named chunks and rebuildable from them.
- **Edits** sit in a delta beside the store, not in it.
- **The store credential** sits in the viewer, search and annotator pods and nowhere else.

Why this shape: it keeps the one property all three kinds already share (one seam) instead of adding a second way to reach
data that only one kind could use; it is the only shape that meets all four facts for all three kinds at once; and it is
reachable in steps that each ship: A done properly door by door (§5), then the store with whole-answer entries, then
find and fetch where size demands it (the atlas's points and a long recording's rows first). Small tables never need
find and fetch: one chunk is the degenerate case.

## 5. The wire, door by door (WB-156)

Every answer that carries rows of data is `application/vnd.apache.arrow.stream`, encoded by one function
(`workbench.arrow_answers.arrow_answer`, which writes each table through `workbench.arrow_ipc.encode_arrow_stream`), from
the Arrow the service read. JSON stays for control answers only: who am I, the list of datasets, a descriptor, a status,
a profile, a check, a tree, an error.

Common rules:

- **The table's own types.** A column the table holds travels with the type Lance read it as: an `int64` stays `int64`,
  a `float32` stays `float32`, Lance's `_rowid` stays `uint64`, a score stays what Lance computed (`_score` and
  `_distance` `float32`). A column joined from another table (a document's title, a frame's caption) carries that
  table's type. A browser reads a 64-bit integer as a `BigInt` and renders it exactly.
- **Closed text is dictionary-encoded.** A text column the answer itself makes from a closed set (a hit's `_dataset` and
  `_table`, a derived graph node's `type`, a neighbour's `direction`, the waveform's `cut`) is `dictionary<int32, utf8>`.
  A text column the answer passes on from a table keeps the table's type under whatever name it is answered (the
  knowledge graph's `entity_type`, its subgraph node's `type`).
- **Hits fused from several corpora keep each corpus's types.** Corpora are written by different pipelines, so one
  column name may be typed differently in two of them (a year as `int64` in one and as text in another). A column the
  corpora type alike keeps that type; one they type apart is a dense union with one child per type, named by its type,
  each hit's cell in its own corpus's child, which arrow-js reads as the member it holds. Fusion ranks by the hits'
  identity (`_dataset` and every corpus's key fields, a null field and a field a corpus lacks each a value of its own) and their ranks alone, so no column's type
  decides whether hits fuse.
- **A blob is its size alone** (`struct<size: uint64>`, `workbench.lancekit.blobs.blobs_sized`), at every door and at
  whatever depth its column holds it, a struct's member or a list's item included. The rest of Lance's blob descriptor
  says where the bytes are kept, an external blob's object location among it, which no reader is told; the bytes are
  reached through the signed media door. The size is null where the row does not say it: Lance records 0 for a whole
  external object (`lance_docs/lance/format/table/blob.md` § Descriptor Kinds). What opens the object tells it: a row's
  detail and a signed link (`size`).
- **What the answer is about rides in the schema's metadata**, as UTF-8 strings (a JSON value where noted).
- **Several tables in one answer** are consecutive IPC streams in one body, each named by its schema's `part`, in a fixed
  order. The browser splits the body at each stream's end-of-stream marker and reads each with `tableFromIPC`
  (`@workbench/arrow`'s `rows.ts`): arrow-js 21.2.0's `RecordBatchReader.readAll` merges a stream with no
  record batch into the one after it.
- **Text is cut at the read**, never after it: a listing's text cell is read through Lance's `left()` to the cut it names.
- **A binary cell is never read** by a listing: the column is answered as nulls of its own type and named in the
  metadata's `binary` (a JSON list). Both rules hold for the cells a listing joins on from another table (a document's
  titles and details, a frame's caption) as for the row table's own.

Every door about one document or one item takes its key in the query (`key=`), never in its path: a key is any text, and a
slash in it would end a path's segment however it is written, since a server decodes `%2F` before it routes and a gateway
may refuse it (Traefik 3.7.8 answers 404, measured 2026-12-23).

| Door | Answer |
|---|---|
| `GET` and `POST /api/search` | one stream of hits: the row table's hit projection with its own types (a union of them where fused corpora type a column apart), `_score` or `_distance` as the leg ranked, `_rrf` (`float64`) where hits were fused, `_dataset` and `_table` (dictionary), and `caption` and the document-only titles and details with their tables' types where declared |
| `POST /api/atlas/chunks` (the lasso), `POST /api/atlas/chunks/by-key` | one stream of the row table's hit projection with its own types and the document-only titles, details and caption as above, without `_dataset`, `_table` or a score: each door reads the one dataset its request names, from its default search's row table, by-key from the one `table` names where a search of the dataset lists its rows (an item records the table it was read from, and a key may name a row in each of two; any other is a 404), and ranks nothing; the lasso's rows come in the order their ids are asked in, an id asked twice once, at its first place, by-key's in no order; with `alignments` (the alignments column, its own type) where the dataset declares one on the row table; by-key adds `key_fields` (JSON) to the metadata, the columns an item is named by in the order a key gives its values, and leaves out a key no row can have |
| `GET /api/rows`, `GET /api/documents`, `GET /api/document?key=…` | one stream of hits or documents, the rows narrowed by `filter` (repeated, §6.2); a page carries `page` (JSON: `total`, `page`, `page_size`, `pages`, `has_next`, `has_prev`, and for rows `counted`, false where `total` says only that more follow) and `cut_at` (the characters a text cell is cut to) |
| `GET /api/atlas/matches?space=…`, `GET /api/datasets/{id}/tables/{t}/matches` (`q`, `filter`) | every row that matches, as a set of row ids (§6.2): `block` (`int64`) and `rows` (`binary`), one row a block; `matched` and `total` in the metadata |
| `POST /api/datasets/{id}/query/items` | the items a query's answer names by their whole key: one stream, `rowid` (`uint64`) in the order the answer names them; `named` and `missing`, how many different ones it names and how many of them no row holds, and `cut`. They are read from the answer the page is of (`answer`). One of SQL cut at its 16 MiB is asked once more for its key columns alone, and refused 409 where the rows it held are not the first of that (among them, where it states no order); a key column it lacks or holds twice is refused by name |
| `GET /api/doc-chunks?key=…`, then `GET /api/doc-chunks/{chunk}` | the manifest of the document's rows (§8), then each chunk: the document's rows in it ordered by the declared start, with `alignments`; `doc_id` in the metadata of both |
| `GET /api/datasets/{id}/tables/{t}/rows` (narrowed by `filter`, repeated: §6.1), `…/rows/{rowid}`, `…/graph/rows`, `…/tree/rows` | one stream: `_rowid`, every column as read (text cut to the page's or the detail's characters plus one, a list to 50 items, a blob as its size), and for a search or a ranking the column `ranked_by` names (`_score`, `_distance`: a table may hold a column of its own under either name, and is then not ranked by it); what an answer does not read is nulls of its own type: a plain binary column, one Lance cannot name (a backtick in it), in a page a vector (its dimension is its column's), and the nested cells past the 16 MiB one answer holds of them (`PAGE_WHOLE_BYTES`); `page` (JSON: `table`, `qualified`, `version`, `columns` (each with the `operators` a filter may ask of it), `total`, `counted` (false where a filter's scan stopped at the page: `total` is then the least there are), `offset`, `limit`, `max_offset`, `unread`, the columns not read, `ranked_by`, and a node's `extent`); a row's detail reads its vectors and adds `media` (JSON: column → media type) |
| `GET /api/row?key=…` | a described dataset's one row by its key (repeated: its document's key, then a value for each other field of the item's, which is how every door, link and task names an item, whatever the declared key's order: `Identity.item_fields`): the row's detail as above, from the declared search's row table, or the document's row where that holds none by the key; `page.table` names which |
| `GET /api/datasets/{id}/history?table=…` | JSON, `no-store`: a table's versions newest first, at most 100 (25) and `next_page`, each with its commit time, rows, rows gained, operation, whether it built, renewed or dropped an index (`indexes`; Lance names all three `CreateIndex`), and on a lakehouse who wrote it, its run and job; `unreadable`, the versions of the page whose manifest Lance cannot read; its tags (at most 100, the rest counted); `provenance` says whether anyone keeps who wrote what (`viewer.services.history`) |
| `GET /api/neighbours?key=…` | the items nearest one by its key (at most 100): one stream of hits as `GET /api/rows` answers them, nearest first and the item itself left out, each with `_distance` (`float32`) as Lance answers it; `neighbours` in the metadata (JSON: `vectors`, `<table>.<column>`; `model`; `metric`, what the distance is; `indexed`, whether an index ranked them; `why`, where the dataset declares no vectors or the item holds none, with no rows) |
| `GET /api/datasets/{id}/labels/item?key=…&table=…&version=…` | one stream: the labels one publish holds of an item (`document=true`: of its whole document, for a time line), in the columns a task's work is served in (§1.7) with, beside them, the item's keys and table version and who accepted each and with which model; at most 10,000 labels and 16 MiB, a cut said in the metadata and in `X-Read-Summary`. A longer cell than any label holds is cut or left out as Lance reads it (`shortened` in the metadata says of how many labels). The table is held open for the person as a dataset's own are, at the version the list named, each request asks whether they may still read it, and the answer is kept under its tag. `…/labels` (the publishes) and `…/labels/gone` (how many labels are of items the dataset no longer has, asked for by a person, bounded and stopped when they leave) are JSON |
| `GET /api/diarization?key=…` | one stream of the document's turns ordered by start, the turns table's own columns (`turn_id`, `speaker_label`, `start`, `end`); `built` and `doc_id` in the metadata; no columns where none is built |
| `GET /api/datasets/{id}/documents/peaks?key=…` | one row: `duration`, `decoded`, `floor_db` (`float64`), `sample_rate` (`int32`) and `samples_per_bucket` (`int64`), the stream's samples a second and the samples one bucket spans, counted from 0 on the media's own clock (both 0 with no sound; the bucket is the fewest whole samples that keep the recording, and a second more than its header says, within 360,000 buckets, never under a millisecond's, so an hour has just under 100 buckets a second and anything under six minutes 1,000), `audio` (`bool`), `cut` (dictionary, null when whole), `levels` (`binary`, three bytes a bucket) |
| `GET /api/graph/subgraph` | two parts, `nodes` (`id`, `<label>:<key>` as the description calls the node type; `name`, its key where none is stored; `type`, what the node type's `type` column says, else its label; `mentions`, how many relationships it has to passages, or what its `rank` column says; `videos`, the documents those passages are of) and `edges` (`source`, `target`, `description`, `type` and `weight`): an edge is every relationship from one node to another, and those that run back are another edge; `type` is what each one's `kind` column says, else its type, and `description` what each says, the first four of either a line each, and `weight` (`float64`) how many relationships the edge stands for; `built` in the metadata. A passage (a node type that is a part of a document) is not drawn. With no entity, the overview: the entities that relate most to each other, grown from the best connected one, and those that relate to nothing only where the bound leaves room |
| `GET /api/graph/search` | one stream of matches (`entity_id`, `name`, `entity_type`, `mention_count`, `videos`); `built` |
| `GET /api/graph/entity` (`id`) | four parts: `entity` (the node's row; none for an id that names none), `passages` (`passage_id`, an id as a node's; `doc_id`, `title`, `start`, `end`, null where a passage has no time, `text`), `neighbors` (`entity_id`, `name`, `entity_type`, `relation`, `description`, `direction`; the kinds of the relationships between the two that way and what those say, the first eleven of either a line each) and `cooccur` (`entity_id`, `name`, `shared`); at most 40, 30 a direction and 12, `more` on each saying how many it leaves out, which `X-Read-Summary` names too; `built`, and on `entity`, where the id names no node, `why`. An id is the node's own, or its key alone where one drawn node type holds it, which is what a link written before a graph had node types carries; the answer names the node's own |
| `POST /api/graph/neighbours` | an entity (`entity_id`) and those drawn (`shown`, at most 5,000): two parts as the subgraph's, `nodes` (its neighbours not drawn, at most 100, those with the most relationships to it first, then the most mentioned) and `edges` (theirs to it, to each other and to those drawn); `more` on `nodes`, how many further neighbours it has. Never kept |
| `GET /api/graph/paths` (`from`, `to`) | three parts, `nodes` and `edges` (the entities on the paths and every relationship among them, as the subgraph's) and `paths` (`path`, `step`, `int32`; `id`), at most 25, the most related first; on `nodes`, `steps` (null: none within `most_steps`, 6), `total` (how many there are in all) and, only where it stopped short, `cut` (a text: why the search stopped, the answer then neither kept nor tagged). § Paths below |
| `POST /api/graph/rows` | the entities of a selection (`entity_ids`): one stream, `_rowid`, the dataset's rows the passages related to any of them are, at most 1,000 passages looked for; `passages`, how many there are, and `cut` in the metadata. A passage whose table is the items' own is its own row. Any other names its document and holds its words but no key of its row, so it is the row of its document that starts when it does and holds its words (the graph may keep only their start), or in a dataset with no time the one that says the same; `cut`, a text there only where something was left out, says how many passages no row says. Never kept |
| `POST /api/datasets/{id}/query` | one stream: a page (at most 200 rows) of what a person's own query answers, its columns with the types the engine gave them; `page` (JSON: `columns`, each with what it names of the graph where the query is Cypher's, `total`, `offset`, `limit`, `answer`, `ordered`, `cut`, `left_out`). § 11 |
| `POST /api/datasets/{id}/query/graph` | what an answer in Cypher draws: three parts, `nodes` and `edges` as the subgraph's, the nodes in the order the answer's rows name them, at most 500, and `passages` (`id`), those it names, at most 5,000, `more` how many it leaves out; on `nodes`, `answer`, `named` (how many nodes it names), `missing` (how many of them the kept graph does not hold), `every` (whether every relationship among the nodes drawn is, the answer naming none between them) and `cut`; `built`. § 11 |
| `GET /api/datasets/{id}/tables/{t}/graph` | two parts, `nodes` (`id`, `name`, `type`, `mentions`, `rows`, `first`, `labelled_by`) and `edges` (`source`, `target`, `description`, and `weight`, `float64`, what the edge was ranked by); `diagnostics` (JSON) on `nodes` |
| `POST /api/datasets/{id}/tables/{t}/graph/neighbours`, `GET …/graph/paths` (`start`, `end`) | the same two of a set-up graph, its nodes and edges as that graph's own, found in the read it is drawn from (not in the nodes and edges it was cut to); the read's `extent` on `nodes` |

Unchanged, because each is a control answer or already Arrow from its table: the atlas's points and status, a dataset's
schema (`GET /api/datasets/{id}/schema`, §6), a plain table's atlas, profile and checks, the derived tree and topics (a hierarchy, not rows), a chunk's alignments (one cell's
word timings), and a task's labels. Two answers are computed rather than read, and their columns are typed as the panel
reads them: a plain table's graph (its nodes are keys the builder makes, `i:1` and `s:1`, with counts over a sample) and
the waveform.

**Paths.** `viewer.services.graph_paths` finds the shortest paths between two nodes for the knowledge graph and a set-up
graph alike, in lance-csr with the two ends as bound parameters. lance-csr 0.20.0 walks a path over one relationship type
and integer keys alone ("shortestPath over the non-integer key …; it needs integer node keys"), so the nodes are numbered
and an engine is made for the ask, over each pair of nodes once. It counts the paths, then reads at most 2,000 of them and
answers the 25 whose pairs hold the most relationships. It runs in a derived build slot, its deadline the other derived
reads', and stops between its queries once nobody waits. Measured 2026-12-22 (aarch64): the demo's 3,000 entities 7 to
16 ms; 400,000 nodes and 600,000 pairs 34 to 178 ms; 2,000 nodes and 700,000 pairs 43 to 201 ms; the engine 0.1 to 0.7 s
to build, at most +57 MiB. A set-up table of 1,000,000 rows and 300,000 nodes: its read 0.4 to 0.6 s, its paths about
0.3 s and an expansion 0.2 s, +278 MiB at the most, inside the slot's 352 MiB; so a plain table's graph offers both.

The browser decodes each answer with arrow-js (`@workbench/arrow`'s `rows.ts`). A panel reads columns; a panel
that lists rows as DOM builds an object for each row it shows, from the columns it shows. A cell becomes plain
JavaScript by its column's type (`cellValue`): a decimal as its digits with their point, a duration as seconds, a time of
day as `hh:mm:ss[.ffffff]`, a timestamp as ISO 8601 text to the microsecond, a date as `YYYY-MM-DD`, as the JSON answers
wrote them.

### 5.1 When to share memory, when to copy it

Zero copy is not always the better choice. Measured 2026-12-28 (aarch64, pyarrow 25.0.0, numpy 2.4.6, pylance 15.0.0;
the page's in Chromium):

1. **Share a buffer when all of it is kept; copy when a little of something large is.** A page of 50 rows cut from a batch
   of 2 MB texts keeps 172 MiB alive; copied, 95 MiB, for 29 ms (`answers.compacted`).
2. **Never turn a column into objects to compute on it.** 1,000,000 float32 seen as a numpy array take 0.001 ms, as Python
   numbers 191 ms; in the page a loop over the typed array takes 4 to 9 ms, over an object a row 163 to 176 ms.
3. **One forced copy is cheap, so nothing is bent to avoid it**: a 19 MiB answer copied whole takes 5 ms. A copy for every
   batch of a stream is what costs.
4. **Many small pieces cost where rows are picked, not where they are read through.** 1,000,000 rows in 500 pieces sum in
   0.41 ms and in one in 0.34, but 10,000 rows picked take 5.1 ms and 0.57; joining them first takes 5.8.
5. **Tell values apart by order, not by hash.** 1,000,000 uint64 through `np.unique` take 550 to 600 ms, a sort and a
   look at each neighbour 18 (`viewer.services.matches`).
6. **A dictionary pays where values repeat.** 1,000,000 texts of 400 values go from 13.1 to 3.8 MiB in 9 ms; as many that
   all differ grow from 34.3 to 38.2 MiB and take 158.
7. **Hand a buffer to a worker, never a copy of it**: 16 MB there and back takes 0.2 ms transferred and 9 ms cloned.
8. **Compress what crosses a network and is kept.** A map's chunk of 921 kB is 164 kB at gzip's lowest level, for 3 ms.
   How far it shrinks is the data's: numbers in order and codes that repeat by far the most, coordinates hardly.
   A map's chunks and its sample are kept and sent so (`viewer.services.atlas_reads.packed`), so a pod's budget holds about
   five times as many: 1,000,000 points over 100 Mbit/s open in 1.5 s and 7.6 MB, where they took 4.0 s and 36.1. A client that takes no gzip is sent them unpacked. No other answer is compressed.

## 6. One module opens tables, and an answer is keyed by its tables' versions (WB-157)

**One module opens tables.** The viewer and search reach a table only through `pkg/lancekit/registry.py`
(`DatasetHandle.dataset`, `open_once`, `open_at`), and a source only through `pkg/sources.py`. Ruff's
banned-api (TID251) refuses `lance_namespace.connect`,
`workbench.sources.connect_as` and `connect_source` anywhere else (`pyproject.toml`, restated in
`services/viewer/pyproject.toml`). `lance.dataset` itself is not banned, because `from lance.dataset import
ColumnOrdering` would trip a ban on the module path; no viewer or search file calls it. The annotator is out of
scope: its three opens carry `# noqa: TID251` and say so.

**One answer store.** `pkg/lancekit/answers.py` is the only cache of answers: search's hits, the atlas's points and
chunks, the derived views, the knowledge graph, a person's queries, rows, browse, pages, documents, chunks and turns. It is per
pod, inside one byte budget (`WORKBENCH_ANSWER_BYTES`, the chart's `media.<service>.answerBytes`, 0 keeps nothing),
evicts the least recently asked, and builds each answer once however many
ask for it while it is built, whether it will be kept or not: one future per key for a sync door, an awaited flight for
the derived views, stopped when the last caller leaves. Every caller waiting on a build gets its one result or its one
failure; a failure is kept nowhere, so the next ask builds again.

**One kept answer takes at most half the budget** (`answers.KEPT_SHARE`, `Answers.most_kept`): one larger is served,
tagged as any other, and kept nowhere, and drops nothing on its way, so no single answer evicts every other the pod
keeps. Each kind of answer against that half, on the chart's budgets (the viewer's 192 MiB, half 96; search's 64 MiB,
half 32):

- The knowledge graph: its read is bounded by the half (below), so it fits it and is kept.
- What a person's query answers: at most 16 MiB (§11).
- A derived view (atlas, graph, tree, profile, a node's rows): at most `derived_views.ANSWER_BYTES` (16 MiB, refused
  past it), a node's rows at most 8 bytes for each of `STRUCTURE_ROWS` rows (8 MiB).
- A waveform and a spectrogram's coarse levels, plan and tiles: at most `derived_media.ANSWER_JSON_BYTES` as JSON (2,
  5 and 1 MB), smaller as kept Arrow.
- The atlas's manifests, samples and chunks, search's hits (at most `MAX_N` 200 neighbours, or a page of fused hits),
  and the plain table's pages and rows (200 rows, each text cut at 240 characters, a list at 50 items; a row's detail
  at 65,536 characters a cell; the nested cells no expression cuts, 16 MiB of them an answer): bounded in rows and in each cell, not in their number of columns, so a table of
  thousands of wide columns can answer a page past the half; such a page is served and not kept, which is the rule,
  not a failure.

The knowledge graph is answered only kept: every graph door answers from it, and so does the drawing of an answer in
Cypher (§11), so a viewer that keeps no answers (`WORKBENCH_ANSWER_BYTES` 0) refuses them with 503 naming the setting,
rather than building it for every door in a build slot.

What is kept is the graph's structure (`viewer.services.dataset_graph.GraphStructure`): the drawn nodes and the passages
numbered from 0, with the columns of each the description names, and each relationship the two `int32` numbers it joins.
No name of a table, a column or a label, nor anything a person sent, is written into a query to answer from it; a
person's own query in Cypher runs elsewhere, over the tables themselves (§11). It is counted as what it holds, every
buffer its tables reference, each once (`dataset_graph.kept_bytes`, `answers.held_bytes`). That is all it holds because
each column is copied into a buffer of its own as its table is read (`answers.compacted`): the columns of one Lance
`take` lie in one allocation a batch, so a graph made of some of them would hold what the others were read into as well
(1.31 to 1.50 times what was counted, before the copy).

The tables are read as every derived read is (`derived_views.read_spread`): at most `STRUCTURE_ROWS` (1,000,000) rows of
each, evenly spaced past it, all within one `DEADLINE_SECONDS` and one byte bound of values together, the most one kept
answer takes and never past `READ_BYTES` (96 MiB), so 96 MiB on the viewer's 192 MiB. A read holds its bound: of the
chunk that would pass it, the read keeps the longest start that fits, found by what those rows themselves hold (a
bisection over the chunk's slices), copied, and the rest of that chunk is freed; so what the read counts is at most the
bound whatever its rows' widths, and the same rows for a table version and a bound. It counts each row's id, 8 bytes,
which is dropped once read, and what the structure adds is at most 8 bytes a row (a relationship's two numbers, a node's
two counts); a table that is several of the graph's node types and relationships has its id counted once for each. A
column is counted once for each node type that keeps it, and once for the relationships it says something of, since a
null or repeated key leaves a node type rows of its own; and each time with a bit a row, which a column holds for every
row read once one of them is null. So a graph read to its bound is kept, whatever the half is (measured from 1 KiB to 96
MiB). The tables are read in the order the graph is used: the drawn node types, the relationships between them, then
what a node's panel lists, the relationships to passages and the passages; each read is handed what those before it
hold. A deadline passed before any row is read is a 503, and a graph built from less than every row says which tables
were read in part, how many rows, and why, in its status's `cut`. Should one be counted past the half all the same, it
is served, a warning logged, and built again at its next door.

Measured 2026-12-23 on pylance 15.0.0 and pyarrow 25.0.0 (aarch64, the media image's allocator settings), the process's
resident memory with the graph kept less with it dropped, four builds each, read to 96 MiB, on two graphs: text keys,
400,000 entities, 600,000 relationships, 1,500,000 mentions and 400,000 chunks of 200 characters, read in part; and
integer keys, the most the structure can add to a read, 1,000,000 nodes whose own table is also three of the four
relationships, 1,000,000 rows in the fourth, read whole.

| Keys | Counted, of the half | Resident, kept less dropped | A cold build's peak | The structure |
| --- | --- | --- | --- | --- |
| text | 53.3 of 96 MiB | +53.3 MiB (1.00) | +164 to +166 MiB | 0.5 to 0.6 s |
| integers | 45.8 of 96 MiB | +45.8 MiB (1.00) | +154 to +155 MiB | about 1.0 s |

A cold build takes one of the viewer's derived build slots (503 with Retry-After when none is free), whose 352 MiB it
fits.

**The key** is `AnswerKey(dataset, reads, request, revision)`:

- `dataset`: the source, its namespace and the dataset's id (`answers.dataset_of`), so no key of one dataset is
  another's, whatever their declarations and tables have in common.
- `reads`: per table the answer read, its qualified name, its location (`ds.uri`), its version and that version's commit
  time (`ds.get_version()["timestamp"]`, read off the manifest already loaded; pylance's docstring at
  `.venv/lib/python3.13/site-packages/lance/dataset.py:2698-2721`).
- `request`: a digest of everything else the answer depends on (the door, its parameters, the declared descriptor the
  caller was given and all the caller was told of what it leaves out, since a door may say so in its answer or refuse
  with it (`answers.declared_digest`); for search the question with runs of whitespace collapsed and its case kept, since an embedder, a
  reranker and a case-sensitive full-text index answer `Apple` and `apple` apart, and each model's endpoint and the name
  the client asks it for).
- `revision`: a digest of the code that answers (`answers.revision`): every file of the `workbench`, `viewer` and `search`
  packages and the version of every library installed, so a release that changes any of them is a new key, and nobody
  raises a number by hand. What `derive` decodes is another image's: a change to its decoding that leaves the shape of
  its answers alone (`workbench.derived_media`) is not a new key, and a browser may keep a waveform made before it.

The ETag is a digest of the key. A data answer is sent with it and `Cache-Control: private, no-cache`, and an
`If-None-Match` that names it (or `*`) is a 304 with no body. A POST answer is never tagged and is sent `Cache-Control: no-store` (`answers.UNKEPT`): search still keeps its hits in the pod, and the atlas's lasso doors keep nothing.

**Authorization runs before the cache, on every request, 304s included.** A key is only built from the caller's own
opens: `dataset_handle` (the registry's `require_admitted`: Sjöbod's catalog decides a person's read, the workbench's
OpenFGA every other source's), then each table opened as that caller. A refusal raises before any kept answer is looked
up. Two callers whose reads differ get different keys: another dataset, version or location, or another declared
descriptor (part of `request`). An answer whose tables cannot all be named (a search over a table the dataset was not
found to hold when it was opened) gets no key and is kept nowhere.

What the open proves on a reuse is bounded, and the bound is stated rather than closed. A lakehouse decides a
person's read at the vend (DescribeTable with a vend, on the person's token). An open is reused, per caller, until 60 s
before that vend expires. Each request that reuses it asks only a DescribeTable without a vend and, under managed versioning, a
ListTableVersions: Sjöbod authorizes both as a metadata read (`can_get_metadata`: `describe` and `list`
are in Sjöbod's `services/catalog/src/catalog/api/read_actions.py:23`, ruled in `api/authz/rungs.py:432-458`), not as a data read. So a reader whose data grant is revoked
is still served, from their own open and from what is kept, until their vend's renewal point (at most the vend's life
less 60 s: 840 s on Sjöbod's 900 s vends), and is refused at the next vend. One who loses the table's metadata too is
refused at the next reuse. Checking the data read on every reuse would cost a vend (an STS session) per request, which
is what the reuse exists to avoid.

**Never kept:** an answer whose filter depends on the moment it runs. Lance's filter is SQL (DataFusion;
`lance_docs/lance/guide/read_and_write.md:585` and following, which names no moment function). Measured on pylance
15.0.0: a filter may call `now()`, `current_timestamp`, `current_date`, `today()`, `random()` and `uuid()`;
`localtimestamp` and `current_time()` comparisons are refused. A filter naming any of these anywhere in its text,
inside quotes or not, is answered and kept nowhere (`answers.moment_free`): the filter's quoting is the engine's to
read, and an escaped quote can hide a call from a reader that strips quoted text (`E'\'' > now() OR '' = ''`). A
value that only looks like one costs a kept answer, never a wrong one.

**A dataset as it was** (`viewer.services.history.as_of`). A page's address may name one version of one table,
`?asof=<table>@<version>@<commit time>`, or a tag of it, `?asof=<table>@<tag>`, resolved each time the address is opened.
The facts door answers every table at the version current when that one was committed, and the page then reads at those
versions by the same `at=` as any other, so nothing is keyed or cached differently. Every other table at its latest was
the alternative, and is not offered: old rows beside new documents are a dataset that never was, whose keys need not
meet. A table first written later is read at its first version (tables of one load are written seconds apart), and one
whose version of then cleanup removed, or whose manifest is damaged, at the nearest that can be read, each said
(`as_of.unmatched`); the version asked for itself, gone or damaged, is a 410, as is a tag of a branch of the table, which
says the branch. The version of a moment is found by halving over the numbers one listing answers (`version_refs`, no
manifest read), so a table of a thousand versions reads about ten manifests: measured 2026-12-22 on a local table of
1,501 versions, 9 ms for the listing and 4 ms for a checkout, against 546 ms for every manifest. The description applied
is the one that fits the tables as they were (what a held dataset says of itself, below). Where none does, it is the
dataset's as it is now: what it names that a table lacked then is left out and listed (`left_out`), and a view that needs it says
which column of which version is missing.

**What people share, and what they never do** (ADR 0051). A process holds one Lance session a source, whose index and
metadata caches everyone who reads the source shares: an index read for one person's search is not read again for the
next. A person's authority is never shared. Each opens every table as themselves, on their own token and vended key, and
two things hold them apart on one session:

- Lance keeps a table's store client in the session, by the id its namespace client gives (`namespace_id()`) and the
  table, and signs with it, and renews its key through it. So each open is made on a client of a random id of its own
  (`catalog.OpeningNamespace`), never the person's: two opens of one person, one of an expired token, are two clients
  (measured on pylance 15.0.0: under one id the second read on the first's client, and asked the first's dead token for a
  new key). An id is let go with the open it was made for: 1,500 opens left 0.3 to 0.5 MiB.
- An open asks the catalog for its credential by name (`vend_credentials=true`). Someone who may see a table and not read
  it is answered its description with no credential where none is asked for by name, and a read of that
  fails with nothing having said that they may not make it (404 or 500 on the suite's stand-in); asked by name, the
  catalog refuses them.

A request then asks of each table it reads, once, whether it is still the table that was opened, whether the person may
read it and what its latest version is (`workbench.lancekit.one_read`), all its tables at once. The doors, the
dependencies and the answer store ask it freely and are given the first answer, so every part of an answer is of one
version. A refusal and a failure are not kept: whoever asks after one asks again. So a first read of a dataset asks three
questions in a row whatever its tables, what it holds, a DescribeTable with a vend a table, and a ListTableVersions a
table; and a later read one, the last two at once. A read that names a version older than a table's latest asks for it in
one more (DescribeTableVersion) the first time, and once a minute the listing is asked first (below).

What sharing leaves together: an index loaded for one person is waited for by whoever needs it meanwhile, and the wait is
as long as the first person's store takes (measured with a store that waits 3 s a request: 23.8 s), where each would else
load it for themselves. A failure of theirs is theirs alone: whoever waited loads it on their own key.

**What the latest version costs and means.** A dataset's latest version is found by listing `_versions/`
(`lance_docs/lance/format/table/transaction.md:24-31`, V2 naming, latest by lexicographic order;
`lance_docs/lance/format/table/layout.md:226-240`, with the optional `latest_version_hint.json`). A reuse moves a copy
of the held open to the latest (`checkout_version(held.version)` then `checkout_latest()`, `registry.latest_of`).
Measured on pylance 15.0.0 over a local store: on an unchanged table this costs 0 read IOPS
(`io_stats_incremental`); a fresh by-URI open costs about 1. `checkout_version(latest_version)` is not enough: on a table
dropped and made again at the same location with the same version number, it answers the manifest the open already
held, and the read then fails on a data file that is gone.

**A page learns that a table moved on, and reads at it when the reader asks** (WB-217). `GET /api/datasets/{id}/versions`
answers each table of the dataset at its latest version and that version's commit time, in UTC
(`DatasetHandle.latest_versions`), asked as the caller of the handle the caller holds already
(`DatasetRegistry.held`: their admission, and on a lakehouse their own token): each table is asked as a reuse asks it
(`latest_of` above), on the caller's own open, and nothing of the answer is kept for anyone (`Cache-Control:
no-store`). A check is no read: it opens nothing and does not count as the caller's use of the dataset, whose idleness lets
it go (`HANDLE_IDLE_S`, 5 minutes), so a caller who only polls lets it go, and the door then answers no tables and `held: false` until a read opens the dataset again
(`held` is each replica's own: a check another replica answers may be `held: false` too). The app leaves a timed
check answered so and reads nothing; on the reader's return to the page, their own act, it reads the dataset's facts
once instead (which opens it again on whichever replica answers, the page not moved by it) and compares their versions,
so a returning reader is told at once either way. One
check runs at a time per caller and dataset (the handle is theirs alone; an ask while one runs takes its outcome, and
one that waits past `VERSIONS_WAIT_S` is a 503 with Retry-After); it asks no further table once
`registry.VERSIONS_DEADLINE_S` (10 s, on the handle's clock) has passed, and names each table it did not answer in
`unchecked`, with why (not asked before the deadline, gone from the catalog, not readable right now, or one Lance cannot
read): one table that cannot be
read fails neither the others nor the facts. A check asks the tables `one_read.TABLES_AT_ONCE` (8) at once, each on
the caller's own open and context, on threads as many as the catalog-call threads (an ask
holds its thread only while its calls, each bounded by `CALL_TIMEOUT_S`, are waited for, so a catalog that never
answers holds none for good); an ask that starts once the deadline has passed asks nothing and names its table as not
asked, and every ask has ended before the check answers or fails. A table the check finds changed has its facts read
from the open the check just moved (`DatasetHandle._folded`), with no second open and outside the handle's
lock, so a Refresh of several changed tables reads them together. One of other columns, another stated key or another stamp
than the dataset's description was judged on is not folded in, and nothing is opened for it: the check marks the dataset,
for the next read that asks for it as it stands (below) to open it again.

The dataset's facts (`GET /api/datasets/{id}`) and descriptor answer the versions the caller's open of the dataset
holds, and ask the catalog nothing: a dataset opened now is at its latest, and a page opened on one the replica already
held learns of anything newer from its first check, which the app asks five seconds after the page opens (after the
page's own opening reads, so it never holds them up). They read every table's latest version first only when the
request says so (`?latest=true`, `DatasetHandle.as_it_stands`): the status bar's Refresh asks it of the facts, then of
the descriptor where the
dataset has one, so what a Refresh lands on is the latest whichever replica answers it, and so does the facts read
that the page's first check, or a check on the reader's return, makes where it answered `held: false`. Once a page
life has read a dataset at the latest so, every later facts and descriptor read of that dataset in it asks for the
latest too (`readAtLatest`, `#lib/api/datasets.api.ts`): another replica may still hold the reader's open at the
versions it first opened, and a read answered from it would take the page back behind what it was refreshed to. So
the catalog is asked on each of those reads, and only for the datasets a reader refreshed or was told of so. One check within `VERSIONS_FRESH_S` (2 s) of the last
serves both of a Refresh's reads, which is safe because the handle is the caller's alone and a write in those two
seconds is told at the page's next check. Seen on the development estate before (helm revision 90, a seven-table
lakehouse dataset opened three times with its handle held): when every facts read checked first, the page's opening
read took 1,210, 880 and 478 ms against 60, 11 and 11 ms for a local dataset, fourteen catalog calls one after another.

What a check costs, measured 2026-12-21 on pylance 15.0.0. On a local store, a table of 20 versions: moving a held open
to the latest took 0.008 ms on average over 200 asks with 0 read IOPS (`io_stats_incremental`), and 0.07 ms with one
read of 1,944 bytes (the new manifest) after a commit; the door, asked 200 times over HTTP (FastAPI's TestClient) of a
dataset of four unchanged tables, answered in 9.9 ms on average. On a lakehouse each table costs two catalog calls on
the caller's token: a DescribeTable, which proves the table at the name is still the one opened (its uuid; kept, since
ListTableVersions names no uuid, `lance_docs/ns_catalog/spec.yaml:4725-4740` and its TableVersion, `:5070-5100`), and a
ListTableVersions under managed versioning. Against the suite's stand-in lakehouse (`tests/stand_in_lakehouse.py`, a
`sjobod` source of seven tables, on the loopback, 20 asks each, measured 2026-12-21 with no delay and with 60 ms added to
every catalog call, about what one took on the development estate): the versions door made 14 catalog calls and
answered in 97 ms (no delay) and 985 ms (60 ms) asking one table at a time, and in 70 ms and 336 ms asking four at a time
(medians; 14 calls still, each ask's two calls then one after the other, so two rounds of two). A facts read at the versions
the caller's open holds made no catalog call and answered in 2 to 3 ms either way; one asking for the latest
(`?latest=true`) costs what the check costs, 343 ms at 60 ms a call where each of a page's facts reads had cost 1,000 ms
before. A Refresh of the seven tables at 60 ms a call, all seven written since: 1,178 ms and 28 calls when each
changed table was opened a second time for its facts, under the handle's lock, one after another; 368 ms and 14 calls
with its facts read from the open the check moved (none changed: 341 ms; one: 356 ms; medians of 10). So two catalog calls a table per check, now made at once and for eight tables at once, and none on a page's open. Where the check finds a
table with other columns, or another stamp, than the description was judged by, the dataset is opened again as a first open
does it and its description judged by them (`DatasetHandle.outgrown`): a Refresh says of a description what is true of the
tables it lands on, one that fits no more as one put right. Rows written alone open nothing again, and a read that names
its versions keeps the description judged by those.

A dataset's first open by a caller opens its tables the same way, eight at once on the same threads (`_opened_tables`):
each is a DescribeTable with its vend, the manifest's read and, under managed versioning, a ListTableVersions. Opened one
after another, a seven-table lakehouse dataset took 2.3 to 5.0 s on the development estate whenever a service held no open
of it (2026-12-22, helm revision 103: the facts, the schema and the annotator's standing alike), which every other read of
the page waits for. Its first reads read from the opens made then.
The app asks the versions door five seconds after the page opens, then every two minutes while the page is visible and
on the reader's return to it (`#lib/dock/newer-versions.svelte.ts`, which says why five and two), and compares them with the versions of the facts the page
opened at.

Its Refresh reads the facts again at the latest versions (`?latest=true`; the descriptor too, where the dataset has
one), and the dock is mounted afresh on the new versions, so every panel reads them: the
results list and the graph ask again what they showed (the graph's reads and every signed media link are keyed by the
versions the page reads, `#lib/api/reading.ts`, the older versions' links let go once the newer ones' first answer
lands), and a plain table keeps the page, sort, search or ranking, the
row open and the set-ups the reader had. That an open is a Refresh's is said by the Refresh itself, never inferred
from the versions: a dataset opened again from its link, at newer versions or not, opens as a dataset opens. A plain table's reads of its rows and views (rows, a row, a set-up and a
node's rows) each name the version of the page's facts (`version=`), so they read it until Refresh.

**A description is used as far as its tables hold it** (`descriptor.fit_descriptor`). Every role rests on the items'
table, the item key, the document key and, where documents are declared, their table and its media column: without one of
these the description is not used, and says why (`problem`). Every other role stands or falls by itself: one whose table
or column is gone, renamed or of a kind its view does not read is taken out of what is applied and said by its path in
the form (`left_out`; `faults` says what is wrong with the tables alone, for the place that names the role), so no reader of a role asks for itself whether its column is there. A door that needs one answers
those words (`DatasetDescriptor.why_without`), and at the versions a page names it is the description as it fits those. A
table the reader is given no word of leaves its role out for them with nothing said (`registry.unknown_to`). A save is
held to the answers the person gave (`declaring.refuse_unfit`): the form names every role as the description in place
does, those its tables lost with why, and a role left as it was stays in the record as it was named, so it applies again
by itself once the tables hold it. As of an older version, the reasons are in the past tense.

**What a held dataset says of itself fits its tables as they are read.** A dataset's description is judged against its
tables as it is opened (`load_dataset_descriptor`), and a caller's open of it lives as long as they read it. So what the
opening found is kept with it (`registry._Descriptions`: the deployment's file, the record a person set, the stamp each
table carries, and why a table was not read), and a version of a table is told from the one held by its columns with
their types, the key it states and its stamp (`_TableRead.shaped_as`). One of the same, which is what a write of rows or
of an index makes, has its facts folded in, and costs what it did. One where any of them is another has the dataset opened
again whole, as a first open opens it, by the read that met it, once however many meet it together
(`DatasetRegistry._renewed`). Which read does what:

- **A Refresh** (`?latest=true`), and a person's save of a description, ask every table for its latest version and go by
  the dataset opened again where one changed so.
- **A check** (`/versions`) is no read and opens no dataset: it marks the one it finds changed, which the next Refresh,
  the next read by its roles that names no version or the next minute's listing then opens again.
- **A read at the versions a page names** (`at=`, and a plain table's `version=`) is described as those versions are
  (`_described_at`), and asks nobody for it: by the description held where it fits them, by the one stamped on them
  where they carry another. So a page opened before a change goes on by the description its tables carried, beside one
  opened after it. Where nothing fits versions older than those held, they are described as the dataset is now, for the
  view that needs what they lack to say so; newer ones are described by nothing, with why. A read that names a table the
  open does not know (made since, and met by another replica) asks for the namespace's listing, one ListTables, and
  opens the dataset again where the table is listed.
- **A read that names no version** (a project's canvas, an outside client) is judged by each table it opens. What it
  would never come across is looked for once a minute (`DatasetHandle.described`), at a check's two catalog calls a
  table: another stamp on a table that carries one, or, where nothing describes the dataset and such a read is refused
  before it opens a table, a first stamp on any.
- **The facts, the descriptor and the schema** at the versions held ask nothing: what a check found is theirs at the
  next minute's listing.

The read that met the change is not carried on by what opened (`DescribedAnewError`): it may have begun by the roles or
the columns held before, and would look for them in tables that lack them, or have its answer kept as one of the tables
as they are now. Every service's reads are made once more, on the request that found it and below its dependencies,
since a DPoP proof is accepted once (`workbench.media.read_route`); search's limit counts the two as the one search they
are, and the audit trail a query made so as one query. Where the second meets a change too, it is a 503 with
`Retry-After: 1`, on which the app sends a read again.

Counted on the suite's stand-in lakehouse, for a dataset of two tables a reader holds open: a Refresh costs 4 catalog
calls after a write of rows, two a table, and 9 after a column was renamed, those 4 and a whole open's 5 (a ListTables,
and a DescribeTable with its vend and a ListTableVersions a table), the descriptor read that follows it none, and four
readers asking together 9 between them.

**A table Lance cannot read costs itself alone.** Where a newer Lance wrote a table's newest version with a feature or a
file format this one does not know (`lance_docs/lance/format/table/versioning.md` § Feature Flags), or its manifest is
cut short or written over, every open of it fails alike until somebody changes it, which is another thing than a store
that does not answer for a moment. pylance raises both as a builtin of one string, with no code and no cause, and its
type tells the call that failed and not the fault, so they are told apart by the kind Lance prints first
(`workbench.lancekit.unreadable`, which holds what was measured on pylance 15.0.0). The dataset is
then held without the table, as it is without one its reader is refused or one outside its source: the facts, the schema
and the datasets list name it with what may be asked for (the workbench upgraded, the file restored, the table made
again), its own rows and history are refused with that (409 `table-unreadable`), and the dataset's description is used
wherever it needs none of it, and else says which table it is kept from and why. Each table a dataset is held without is
tried again with its next minute's listing, one open each, and the dataset opened again whole once one can be read; a
read of the table itself that names no version does so at once. A table that goes bad while the dataset is held leaves
it by the read that finds it; a check only names it. A table that could not be read right now is as it was: nothing describes the dataset
until it can be, and the dataset is not held.

The versions before one Lance cannot read are read as ever: a read that names one has that version itself opened
(`DatasetHandle._ask_at`), whose manifest alone is read, so a page opened before goes on, its searches included.

**A dataset's schema is the facts its open holds** (WB-220). `GET /api/datasets/{id}/schema` (`viewer.services.schema`)
answers, per table, its version and commit time, its rows, fragments and deleted rows with the compaction settings they
are judged by (`introspect.Compaction`: the table's own config, else Lance's defaults,
`lance_docs/lance/format/table/table_config.md`), its fields (Arrow type,
nullability, a vector's dimension, a blob, text), its unenforced primary key, and each index but those Lance keeps for
itself (`__lance_frag_reuse`) with its kind, a vector's method (`IVF_PQ`), columns and
the rows it covers and does not; then the roles and connections of the description that applies, who declared it (the
deployment's file, the pipeline's stamp, or a person by their principal, and when), the tables with neither, and the
tables the caller may not read or that cannot be opened, each with why. Every fact is the manifest's, read into the
table's facts (`introspect.TableInfo`) when the dataset opens, or at a version a read names (`at=`, held per table
version like every version's facts): a fragment's physical rows and its deletion file's count are the manifest's own
(`lance_docs/lance/format/table/index.md` § Fragments, § Deletion Files), and an index's coverage is its segments'
`fragment_bitmap` (`lance_docs/lance/format/index/index.md` § Loading an index) against them, which is Lance's
`num_indexed_rows` and `num_unindexed_rows` (`lance_docs/lance/guide/indexing.md` § Inspect Indexes and Index Coverage).
`stats.index_stats` is not called: it answers the same two numbers and reads every segment's index files for its other
details (measured 2026-12-21 on pylance 15.0.0: 2 to 7 reads and up to 277 KB an index, 14 reads and 305 KB for a
table's four) and fails where one cannot be read, while the count from the manifest matched it in every case measured
(rows appended after the index, deletions inside and outside its fragments, a delta segment, a fragment wholly deleted,
compaction). Walking the fragments reads nothing (`io_stats_incremental`): 3 ms for 1,000 fragments, 30 ms for 10,000,
176 ms for 50,000 (55 ms the open of that table). So the read takes no row and no index file: a copy of a catalog with
every data, deletion and index file removed answers it the same
(`services/viewer/tests/test_a_datasets_schema_is_read_from_its_tables_metadata_alone.py`, which holds each fact here). On a lakehouse it asks the catalog nothing
past the dataset's open, which every door makes (measured on the suite's stand-in: the first read opening a four-table
dataset made the open's 9 calls, a ListTables and a DescribeTable and ListTableVersions a table; every read after it,
at the versions held or at the page's, made none and answered in 1.5 ms, the median of 200). So it needs no deadline or
fan-out of its own, unlike the versions check, which asks the catalog per table. A dataset with no description it can
use answers the suggestion's roles and connections (`suggestion.suggest`, made with no sample: a sample only tells a
blob's media kind and a column of word alignments, neither a table's role nor a connection), only where exactly one
candidate fits, each marked suggested. Bounded: 64 tables in full (`TABLES`, what one read may name versions of), those
with a role or a connection first, the rest named in `tables_cut`; 128 fields a table (`FIELDS`), its role, key and
indexed columns kept first, the rest counted in `fields_cut`; as many indexes (`indexes_cut`); an Arrow type cut at 256
characters. Not kept in the answer budget: it is built from facts the registry keeps per table version, in memory, so
keeping it would spend the budget on an answer that costs nothing to make again.

**A described dataset's reads name the versions its page opened at** (WB-234). Every door of the viewer and of search
that reads a dataset takes the versions of its tables, one `at=<table>@<version>@<commit time>` each
(`workbench.lancekit.read_at`):
search, documents and a document, chunks, rows, diarization, the atlas's status, manifest, sample, chunks and rows, the
graph, a person's query and what it draws, topics, the description and its suggestion, the schema, signed media links, and a
document's waveform and spectrogram, whose cell `derive` reads back through a link signed at that version. The app names them on every read of
the dataset its page shows (`#lib/api/reading.ts`, applied by `serviceUrl`; the descriptor read names its facts'
versions), so each panel reads each table at the version the page opened at until the status bar's Refresh, and a
write in between changes no panel. Absent, a door reads each table at its latest (the caller's open, moved there), by
the description that fits it there (above): so read outside clients and a project's canvas. The app names them only
while the page is
shown (`reading.leave` as it goes), and what it holds of the dataset is keyed by the versions it was read at: the
descriptor per (dataset, versions) (`datasetView`, `#lib/api/explore.api.ts`), the graph's, the topics' and the atlas's
status likewise, each let go of at other versions when the page moves the dataset on (`reading.forgetOtherVersions`), and a signed media link per the versions it was signed at (`#lib/api/media-links.svelte.ts`), so a read
refused at a removed version is not held for the versions a Refresh reads at, and a project's canvas opened from the page reads at the latest and
is never handed a descriptor or a link the page pinned. A version's number alone names no version of a TABLE:
one dropped and made again under its name counts from 1 again, so its commit time goes with it (`introspect.TableAt`,
`3@2026-12-21T09:00:00.000001Z`, the facts' `version` and `committed_at`), and a version of that number committed at
another time is another table's. The commit time, because every manifest records it on every source and reading it asks
nothing (`get_version()`), where only a lakehouse gives a table a uuid; Lance's own versions carry no identity of the
table beyond its location (below). A plain table's `version=`, an atlas sample's, a cell to sign and a signed link name a
version the same way. A query parameter, not a header: it is part of
the address the answer is cached by (`<img>` sends no header), and the strong ETag of a data answer is of the tables
it read at those versions, so no `Vary` is needed. Rules, each a refusal by name: a malformed value (one naming no commit time too), a version under 1,
a table named twice, more than 64, a name no catalog takes, or a number longer than the longest version is a 422 (every
door taking `at=` is held to it by a test that collects them from the app's published routes); search over several
corpora takes none (422). A read that opens a table its `at=` does not name is a 410 `version-gone` naming the table and
no version: the page's versions predate it (the dataset's description names it since, stamped again), and only reading
the dataset again at its latest can answer it (the app names every table of the facts). A version older than the table's latest that it no longer holds (`cleanup_old_versions`
removed its manifest: "Once old versions are cleaned up, time travel queries to those versions are no longer possible",
`lance_docs/lance/guide/read_and_write.md:1512-1522`) is a 410 `about:blank#version-gone` naming the table and version
(extensions `table`, `version`), as is a table dropped or made again while a page reads it, or one the dataset's
namespace does not list. A failed open at a version is classified by asking the table's latest version alone
(`read_at.version_failure`: its number, `latest_version`, from `ListTableVersions` under managed versioning, else from
the store's listing of `_versions/`; it reads no manifest, so it is answered beside a newest version Lance cannot read),
never by reading the history's manifests: past
it the table was made again (the version was read once), below it its manifest is damaged where Lance's own error says so
(`unreadable.unreadable`), and else cleanup removed it (a passing store failure told apart
from a removal would need every version; it costs a Refresh). The checkout and that ask are catalog calls bounded like every other (`catalog.bounded`, a 503 past it). Each panel that met
the refusal says so in its place with the page's one Refresh (`#lib/dock/VersionGoneNote.svelte`, the status bar's
action), never a Try again, and the bar says which version is gone. Every problem answer is sent `Cache-Control:
private, no-store` (`workbench.middleware.ProblemNoStoreMiddleware`), so a browser never answers a later load with it.

How a version is read: `checkout_version` on the caller's held open (`registry.PinnedHandle`, made per request over the
caller's `DatasetHandle`). The open checked out from is first known to be of the table as it is now
(`DatasetHandle._ask_at`): a lakehouse's by its uuid; any other source's moved to its latest, since an open held of a table
made again in its place goes on answering the old manifest and pages from its caches (measured on pylance 15.0.0). A
version checked out of it is kept, with the table's facts and stamp at that version, per (table, version, commit time),
at most 64 (`_checkouts` and `_reads_at`), and served while the held open is of the commit it came from (one met beside another is
dropped then), so a steady read at a version of a lakehouse's table asks the catalog only to prove the open it holds, one DescribeTable a table,
and never its version's `DescribeTableVersion` again (held by a test counting the stand-in
lakehouse's requests: one, where a checkout per read is two); the first read of a version costs its checkout, on a lakehouse a
`DescribeTableVersion`, for each table whose version differs from the held open's, read when the read is pinned rather
than when a door opens the table. A table's indexes are those its
version's manifest lists (`lance_docs/lance/format/index/index.md:274-279`), so a full-text or vector search at an older
version uses the index that version had. On a lakehouse the version is opened through the catalog's
`DescribeTableVersion` (`lance_docs/ns_catalog/spec.yaml:2797-2803`, a door `docs/sjobod/used-doors.json` already
declares): a removed version is pylance's `ValueError "Not found: …/_versions/<n>.manifest"`, measured on pylance 15.0.0
against the suite's stand-in lakehouse. The storage bases are checked at the version read
(`sources.require_bases_declared`), the source gate holds as for any read, and a blob is opened from the row read at
that version through `blob_reads.open_blob`. The answers kept (§6) are keyed by the tables a read
opened at their versions (`answers.keyed_reads`), so an answer read at one version is never served for another. A send
to a project records the version the descriptor of the page names for the row's table, so the item records the version
the person saw.

**Under managed versioning the namespace is asked.** DescribeTable's `managed_versioning`
(`lance_docs/ns_catalog/spec.yaml:2920-2925`) tells the caller to use the namespace's version operations
(ListTableVersions, DescribeTableVersion) instead of Lance's own listing; the REST catalog's version doors then act as
an external manifest store (`lance_docs/ns_catalog/catalog/rest/index.md:9-11`), and a reader that does not ask it may
see a version up to one commit behind (`lance_docs/lance/format/table/transaction.md:960-968`). Sjöbod answers
`managed_versioning=true`. pylance follows it without a change here: `lance.dataset(namespace_client=…)` reads the flag
from DescribeTable and keeps the namespace on the dataset (`.venv/lib/python3.13/site-packages/lance/__init__.py:281-334`),
and measured on pylance 15.0.0, with a namespace answering `managed_versioning=true`, the open asks
`ListTableVersions` once, `checkout_version` asks nothing, and `checkout_latest()` (and `latest_version`) asks
`ListTableVersions` and finds a version committed behind the namespace's back. So `registry.latest_of` is the namespace's latest on Sjöbod, at one ListTableVersions a request, on the caller's token.

**A table made again is told by identity, not by version.** In the namespace a table is named by its identifier
(`lance_docs/ns_catalog/namespace/object-relationship.md:49-66`), and the directory catalog places it at `<name>.lance`
(`lance_docs/ns_catalog/namespace/supported-catalogs/lance-dir.md:41-55`), deleting the directory on DropTable
(`:246-261`). So a table made again under its name reuses its location, and can restart at version 1.
DescribeTableResponse (`lance_docs/ns_catalog/spec.yaml:2845-2930`) answers `location` (`:2869-2872`), `table_uri`
(`:2873-2877`), `storage_options` (`:2883-2892`) and `properties` (`:2908-2918`), and has no uuid. Sjöbod names one in
the property `sjobod.uuid`.

- For a Sjöbod source, each request that reuses an open asks DescribeTable with `vend_credentials=False` (no store credential is minted) and
  forgets the open when the uuid differs. A dropped table answers 404.
- For any source, the commit time of the version is part of the key, and the open is forgotten when the location reads
  as absent.

**A table made after a dataset is held is served within a minute.** A caller's handle on a dataset is reused, and
after `ABSENT_RECHECK_S` (60 s, the interval the registry already asked a dataset holding a table with nothing to
read again at) its namespace is listed again: one ListTables on the caller's token, no vend
(`lance_docs/ns_catalog/spec.yaml:283-298`, the response's `tables` at `:2767-2785`). Where the catalog lists the
tables the handle holds, and each it is held without is left out for the reason it was (not written yet, refused to the
reader, outside its source, or one Lance cannot read), the handle stands; where it lists others (a table made or dropped
since), or one of those can be read now, the dataset is
opened again whole and a new table is served, its answers keyed like any other. The cost is one ListTables per caller
and dataset per minute, one open of each table it is held without, and a whole open only when one of these answers
changed. A dropped table still stops being served at
once on its next read (the uuid check above), not at the next listing.

**A vended credential is renewed before it expires.** The vend says when it lapses in `storage_options`'
`expires_at_millis` (`lance_docs/ns_catalog/spec.yaml:2890`). An open is reused until 60 s before that
(`registry.EXPIRY_MARGIN_S`), or 300 s where none is named, and is then opened again on a new vend.

Not covered:

- A commit landing between the read of a table's version and the build of its answer is read under the older key,
  until the next request names the newer version.
- A model swapped behind the same embed or rerank URL under the same name is not in search's key.
- A revoked data grant is served until the vend's renewal point (above).
- The atlas's lasso doors (POST) are not tagged.

Pinned by `services/viewer/tests/test_a_page_learns_a_newer_version_of_its_tables_and_reads_at_it.py` (the facts and
the versions door answer a write at once in UTC; a read at the opened version and at the newer one, each with that
version's indexes; a table that cannot be read named and failing nothing else; a check past its deadline; a waiter past
its wait answered 503; a check that is no read),
`services/viewer/tests/test_a_dataset_held_open_is_described_by_its_tables_as_they_stand.py` (what a dataset somebody
holds open says once a column, a type or a stamp of it changed, by every read, and what each costs),
`services/viewer/tests/test_a_table_lance_cannot_open_costs_only_itself.py` (a table named with why wherever it is met and
the rest read; the dataset held, and the table found mended; the versions before it read),
`services/viewer/tests/test_an_answer_is_tagged_by_the_version_of_the_tables_it_read.py` (304, then a new
tag after a commit; a vend renewed; a table made again read as itself) and
`packages/workbench/tests/test_one_memory_budget_keeps_the_answers_last_asked.py` (the budget, an answer past half of
it not kept, one build shared kept or not, one failure shared and not kept),
`services/viewer/tests/test_one_kept_answer_takes_at_most_half_the_answer_budget.py` (a graph read to its bound kept
beside a smaller answer, every door answered from one build of it; nothing kept of the memory its tables were read into; a
viewer keeping no answers refuses the graph), and `services/search/tests/test_search_table_selector.py` (a key names its dataset;
a search over a table not found, or with a filter of the moment, is not kept).

### 6.1 A plain table's rows narrowed by a column (WB-224)

A filter is a column, an operator and a value as text (`workbench.lancekit.row_filters.RowFilter`, JSON in the rows door's
repeated `filter`), never SQL: the column is looked up in the schema, the operator is one its Arrow type offers, the value
is converted by that type, and the predicate is rendered through the one quoting (422 by name for what does not pass).
Several are met together, and they narrow a sort, a text search and a ranking BEFORE those pick their rows (`prefilter`).

Lance reads a filter's column whole where no index answers it and few rows match, so a filtered read is judged before it
runs (`workbench.lancekit.scans`, the viewer's and search's one bound), as a sort is. Measured 2026-12-21 on pylance 15.0.0 over the scale datasets' shape
(`scripts/readings/seed_scale_corpus.py`), the media image's allocator settings, the local NVMe disk, one page of 50, milliseconds
from the page cache unless said, the host under a load of 10 to 20:

| Filter | 1M rows, 1 fragment | 1M, 500 fragments | 10M, 10 fragments | 10M with an index |
|---|---|---|---|---|
| a number, 1 row in 1,000, counted whole | 17 | 197 | 92 (131 cold) | 13 (bitmap) |
| a short text nothing holds, counted | 9 | 212 | 99 | 9 (zone map) |
| `contains`, common, 59 MB on disk (590 MB at 10M) | 81, counted | 331, counted | 21, the page alone; 800 to 970 counted | 23, the page alone |
| `contains`, matching nothing | 74 | 354 | 809 (1,058 cold) | 11 (N-gram) |
| the same, sorted by a number | 199 | 744 | 1,792 | 1,661 |
| within a text search | 95 | 363 | 1,121 | 1,060 |

1.28 GB of vectors read for their nulls took 10.3 s from the disk, 0.9 s from the page cache. So:

- **What it reads** is at most 1 GiB on disk (`FILTER_READ_BYTES`, a sort's own bound), a sort's column counted with the
  filter's. A column whose index answers the filter (a B-tree or bitmap for an equality, an order or a null, an N-gram or
  FM index for `contains`) counts only the rows the index does not cover, so an index lifts the bound.
- **What it holds** is at most 192 MiB (`FILTER_HELD_BYTES`). Lance decodes a filter's column up to a whole fragment at a
  time, whatever `batch_size_bytes` and `io_buffer_size` say: one fragment of 3,000,000 texts of 350 characters held
  960 MiB. The largest fragment's rows times the column's decoded width is judged; what was measured was never more than
  36 MiB past it, which the slot's 256 MiB holds.
- **How many rows match** is counted by the same scan while the columns are under 128 MiB on disk (`FILTER_COUNT_BYTES`);
  past it the scan stops at the batch that shows one row more than the page, and the page says that more follow. A sorted
  page is always counted, since a sort reads every key.
- **How long it runs** is at most 15 s (`FILTER_SECONDS`, through `catalog.bounded`), in the one slot a sort takes too, which
  the scan itself holds until Lance answers. It is read a million rows' fragments at a time, and stops between two steps
  once every caller waiting for it has left: a scan that finds nothing answers no batch to stop at. A sort is answered by
  15 s too, but it is one step: past that it runs on, and holds the slot, until Lance answers.

- **How many files it reads ahead** is as many as hold 64 MiB of its columns on disk, at most 16
  (`scans.scan_options`), so a table of many small files is not read one round trip after another. Measured 2026-12-28
  behind a store that waits 20 ms a request, 1,000,000 rows in 500 fragments: a filter that finds nothing was refused at
  15 s one file ahead and answers in 2.0 s; every match took 11.2 s and takes 0.75. A sort reads its column so too: the
  first 50 of those rows took 11.1 s and take 0.75, holding 31 and 32 MiB; of 600,000 texts of 900 characters in 6 files
  0.42 s and 0.18, holding 85 and 118. The bound is in bytes since one in rows is none: five
  fragments of 90 texts of 2 MB held 275 MiB one file ahead, 476 to 576 MiB sixteen ahead, and 275 by this rule. That is
  still past the slot's 256 MiB, on a filter judged to hold 180: the judgement is short on texts that long.

**A text search and a list of the rows most like one** scan nothing where an index answers them, so they take no such slot;
but a store that stopped answering holds them as long as it likes, and Lance ends none from outside. Each of their steps
(the tables' opens, then the ranking and its rows' cells) therefore runs on one of 16 threads kept for them
(`workbench.lancekit.timed_reads`), and one read has 16 s from its start, its waits in line for a thread among them, so it
is answered or refused within the 20 s the app waits. What search waits for a model has a time of its own and is not of
it. A step holds its thread until the store answers, so a pod never has more than 16 stuck, and no thread that answers
requests is held past the 16 s. While some of the 16 may still answer, one more waits its 3 s in line and is refused with
Retry-After; once all 16 were given up, it is refused at once in words that say what they wait for, and with no time to
ask again, since the app would ask by itself and keep the person waiting. Two who ask the same share one read, each
waiting no longer than its own time. A slow open that was given up still ends, and is held for whoever asks next. Measured 2026-12-28 on a table of 20,000 rows in the pinned RustFS behind a store made to
wait 24 s a request, 18 asked at once: 16 were refused at 16.0 s, 2 at 3.0 and one asked after them in 3 ms, the datasets
list answered in 5 s, and the threads were free as soon as the store answered. On a sound store it costs nothing that
shows: at 20 ms a request a search took 56.4 ms before and 55.2 after, similar rows 81.3 and 81.4.

A plain binary column takes no filter (Lance reads each value whole). A list takes one, whether it holds a whole item
(`array_has`: 5 reads of 1.2 MB over 200,000 rows, where its nulls took 1,179), and a JSON value whether its text, as the
page writes it, holds the words (`json_extract`: 8.1 MB). A blob column's nulls read its descriptors alone.

A ranking asks the table what it can answer first. A full-text query of one quoted phrase needs an index that keeps
positions (`with_position`, off by default: `lance_docs/lance/format/index/scalar/fts.md`), and is refused by name where
it keeps none. A vector with a null, a NaN or an infinity in it ranks nothing, nor does one of zeros where the metric
compares directions (`workbench.lancekit.nearest.compared_by`, the one rule of similar rows, an item's neighbours and the
grid's find-similar). And Lance names its score `_score` and its distance `_distance`: it cannot rank a table by words
that holds a `_score` of its own of another type, and answers its own number in place of one of the same (measured
2026-12-23 on pylance 15.0.0), so neither is offered there.

### 6.2 Every match, for the map (ADR 0053)

The Atlas lights every row that a search's words and the dataset's filters find, whatever Results has listed. The viewer
answers them as a set of row ids (`viewer.services.matches`), and each point asks it about its own: a set over the map's
own order would be another answer for each way its chunks arrive, and for a sample. The set is a table of blocks of 65,536
row ids, each its matches as sorted 16-bit numbers while they take under 8,192 bytes, else a bit a row (the array and
bitmap containers of a Roaring bitmap). A row id may be an address, a fragment and a place in it: a block is then a stretch
of one fragment.

Judged and bounded as §6.1's filter is, in the same slot and with the same deadline, except that every row is read, so
nothing stops at a page. It is whole or refused. A full-text search answers the row ids its index finds with the filter
before it (`prefilter`), whatever number a ranked search would list. A map of another table than the items' is marked by
the items' key columns, hashed: at most 4,194,304 different ones. The answer is kept in the answer budget by its tables'
versions. One page asks several reads of the one slot at once (Results' page and the Atlas's match of one filter, the items like the
one open, a column's spread, an item's published labels), so every door that takes it waits in line for it for up to 3 s before it
is refused (`workbench.build_slots.in_turn`), on the event loop, holding no thread: what is read before the slot is read a
second time once it is this one's turn, never while it waits.

Measured 2026-12-27 on pylance 15.0.0 on the local NVMe disk, the first read of a process and the next, milliseconds:

| Match | Rows | First | Next | The answer |
|---|---|---|---|---|
| 145,175 rows, a number | 115,742 | 8 | 6 | 24 KiB |
| 145,175, `contains` | 506 | 52 | 31 | 1 KiB |
| 145,175, a common word, by its index | 97,117 | 54 | 22 | 24 KiB |
| 145,175, that word and a number | 83,124 | 38 | 34 | |
| 1M, one topic of twenty | 50,000 | 23 | 9 | 98 KiB |
| 1M, a word, by its index | 2,452 | 11 | 1 | |
| 10M, one topic of twenty | 500,000 | 104 | 116 | 977 KiB |
| 10M, a number, half of them | 5,197,711 | 1,156 | 534 | 1.2 MiB |
| 10M, `contains` | 23,653 | 588 | 482 | 47 KiB |

Row ids are told apart by their order (§5.1), and a map of another table looks each point's key up among the matching
ones, sorted. Measured 2026-12-28 on numpy 2.4.6, under load: 4,800,000 matches in 0.3 to 0.7 s, where hashing them took 1.9 to
2.1; a map of another table with 200,000 matching keys in 0.3 s, where it took 9 to 15 and 500,000 were refused.

In the app, on the same machine under a load of 8 to 9, from the press on "Add filter" to the frame that shows the lit map
and its count, Results and the Atlas both open, the first time and again:

| Filter | 145,175 rows | 1M | 10M (a sample drawn) |
|---|---|---|---|
| a number | 80 / 40 ms | 267 / 58 ms | 2,181 / 38 ms |
| `contains` | 386 / 56 ms | 405 / 49 ms | 1,160 / 46 ms |

The viewer held 495 MiB after the first of them and 1,499 MiB after the last, under a pod's 2,048 MiB; how much of it is
Lance's cache was not told apart, and the local stack runs without the media image's allocator settings.

`GET /api/columns` names the columns of the items' table whose filter stays within §6.1's bounds, those the description
names first, and `GET .../tables/{table}/values` what one holds, by the reader of a selection's numbers (§8.10): its 50 most
frequent names with their counts, or a number's least and greatest.

### A few rows' cells, whatever they hold

Nothing sets memory aside for an ordinary request (`workbench.media.memory`), so a page, a list of hits, a listing of
documents or a view's first rows must hold little whatever the table's cells are. `workbench.lancekit.cells` is the one way
they are read, published labels among them. Among small rows, cells of 40 MiB are read
holding **under 150 MiB**, 200 hits of a search with sixteen such cells among them up to 202; what is left past that is listed below.

- **The columns of any length come two rows a batch, four of more than 100 rows; those of fixed width beside them in one.** The cells
  are read on the request's own thread and the columns beside them on one of 40 kept for that, never on those a source is asked
  about its tables on; with all 40 taken a page waits for one, and nothing else does.
  Lance decodes a batch's cells whole before anything cuts them. Lance cuts
  each text as it decodes it, since it decodes about four batches ahead of a reader that is slow, whatever `batch_readahead`
  says: sixteen texts of 24 MiB held up to 383 MiB behind such a reader, and 94 once cut by Lance.
- **Rows are asked for together only while that fetches little**: 32 MiB of files, or 4 MiB of rows at the table's average
  where a row's wide cells take at most 64 KiB on disk. The rest are asked for in steps: of longer rows the first two, then
  4, 8 and 16, each step at most what 16 MiB holds were its rows as long as the longest of the three steps before it, which Lance
  measures before it cuts them. So a table's average decides the first step alone, one long row makes the next three steps small,
  and rows that are short again are soon asked for 16 at a time.
- **A page of a table of many files asks the store for no file but those its rows are in.** What a column takes on disk only the
  data files' footers say, a request each (`bytes_on_disk`), so a read goes first by the whole size of the files that hold its
  wide columns, which the manifest says (`row_bytes`). That is never less than the columns take, so it makes a step smaller and
  never larger. It is enough where it says the rows are short. Where it says they are long, the footers are read, once a
  version, of a table of at most 256 files (`FOOTERS_ASKED`) or of no more files than the rows asked for; of more files the read
  goes on by the manifest, in smaller steps, unless a sort or a filter has had the footers read already. A public table of 226
  files (3.8 TB, films inline), read over the internet, takes 227 requests once and then 7 a page (0.5 to 1.2 s), and 42 a page
  without the footers (2.3 to 2.9 s); one of 1,455 files and 1.5 billion rows takes 23 requests for its first page (0.9 s). What
  the smaller steps cost a table just past the line: a page of 50 rows beside pictures of 1 MiB in 257 files takes 0.23 to 0.28
  s at 20 ms a request, and 0.07 to 0.12 s with the footers (2026-12-28, pylance 15.0.0). What a scan is judged by (a sort, a
  filter, a ranking, a check) stays the footers' exact figure, asked for only where an index leaves rows unread: of 300 files it
  is 300 requests at once, 0.2 s at 20 ms each, beside the 900 of the scan itself, 19.5 s, and the manifest's would refuse what
  fits.
- **A search or a filter finds its rows by their ids first**, then reads them so: Lance answers a ranking's rows in one batch,
  and a filter read one row a batch looks at the whole table so (12 s of 1,000,000 rows, 45 ms by their ids). It costs no
  request more: a filter's scan answers its own key and the columns of fixed width as it finds the rows.
- **A door that answers texts whole answers at most 1,048,577 characters of one** (one more than an item's text may have, so
  a longer one is still refused where it is saved) **and 32 MiB of them** (and the batch that passes it), 64 of a document's parts, past which a text is its
  first 240 characters and a cell of another kind a null. A text joined onto each hit from its document has its share of the
  32 MiB. No row is left out, and `X-Read-Summary` says the cut (§10).
- **A view set up on a table** reads its first 2,000 rows so, and sizes the chunks after them by what those decoded to; 64
  rows a chunk of a table of long rows.
- **A sort by a column of more than 64 KiB a value on average** is refused where the whole column decodes to more than
  144 MiB. The average is that of at most 256 evenly spaced rows, or what the column takes on disk where that is more: long
  cells that lie between those rows and compress well are not seen (below).

What is not bounded, and by what:

- one row's own cells, about twice over;
- a plain binary cell behind a media link, of any size, about twice over, and as many at once as are asked for: a cell of
  320 MiB holds 640 MiB before it is refused as past the 16 MiB such a link serves. No expression of Lance's tells a binary's
  length, and a file's metadata tells only its pages', one of which holds a long cell or thousands of short ones;
- a step of rows all longer than those of the three steps before it, which is fetched whole: 16 cells of 40 MiB that do not
  compress, after 34 short rows, held 540 MiB. The three steps after it are small, a row each where the longest is past 8 MiB;
- the first step of a table whose average is small, up to 4 MiB of rows by that average: the same 16 cells among 400,000 short
  rows held up to 700 MiB, all in that step, and more of them there would hold more. A smaller first step costs every ordinary
  page 12 to 59 ms;
- a sort by a column whose long cells lie between the 256 rows its width is judged by, and take little on disk: 16 repeated
  texts of 40 MiB among 2,016 rows held 1.3 to 2.0 GiB. Looking at every cell's length first costs what the sort does (64 ms
  beside 66 of 1,000,000 short texts), and holds the cells of a batch whole itself. A filter's width is judged by the same rows;
- cells that are no plain text (a list, a struct, a dictionary's word), about five batches of which can wait for a slow reader;
- long cells that lie together past the first 2,000 rows of a table a view is set up on, or in a column a sort, a filter or
  a check scans whole: a scan's batch is decoded whole (§6.1);
- keys: the item keys a filter is matched on;
- the thumbnails of one item's frames in a plain binary column, about twice over: they are read as the frame is found, since
  a second read would cost each tile of a gallery a request more. The points of an atlas are of fixed width but for what
  they are coloured by.

A graph's passages are looked for in the first 1,048,578 characters of a row's words, read the same way.

Pinned by `services/viewer/tests/test_a_few_enormous_cells_never_take_a_pods_memory.py` and
`packages/workbench/tests/test_a_few_rows_cells_are_read_holding_a_few_of_them.py`.

### A check of a dataset's keys and references (WB-223)

"Check this dataset" (`GET /api/datasets/{id}/check`, `viewer.services.integrity`) reads the key and reference columns
the description names, in the scan slot a filter takes and under its time, when a person asks. Lance streams the columns;
the viewer holds a 64-bit hash of each key, sorts them, and counts the runs. Lance's SQL counts repeats itself, and was
measured and left: it is quicker and holds ten times as much, with no bound the viewer can set and nowhere to stop it.
Measured 2026-12-22 on pylance 15.0.0, the media image's allocator settings, the local NVMe disk, a page-cached table, a
key of three columns:

| Counting a key's repeats | 1M rows | 10M rows |
|---|---|---|
| `LanceDataset.sql`, `GROUP BY … HAVING count(*) > 1` | 0.05 s, +112 MiB | 0.26 s, +937 MiB |
| Arrow's `group_by` | 0.09 s, +475 MiB | 5.4 s, +2,312 MiB |
| hashed in the viewer | 0.09 s, +17 MiB | 0.72 s, +100 MiB |

A whole check (two keys and a reference) took 0.2 s and +18 MiB over the 1M dataset, 1.9 s and +115 MiB over the 10M one.

- **What it reads** of a table is at most 16,777,216 rows (`CHECK_ROWS`) and the 1 GiB on disk any scan may read; past
  either, one block of 65,536 rows in every so many, spread evenly, and the finding says it is of a sample. 40,000,000 rows
  were read so in 2.1 s. A key found twice in a sample is a fact; none found is said to be none in what was read.
- **A reference** is judged against every key of the table it names, streamed past the references held, so one with no
  target is a fact whatever was sampled; a target past the bytes a scan may read is not judged against, and that is said.
- **What it holds** is 8 bytes a row read and its counting's own, 1,048,576 rows at a time (`TALLIED`): at most +201 MiB
  measured, 13,369,344 references every one of them broken against 16,000,000 keys (6.4 s), within the slot's 256 MiB.
- **How long it runs** is at most 10 s, inside the slot's 15, after which it answers what it found and names what it did
  not reach; an answer time cut is not kept, and any other is, until a version of its tables changes.
- **What it says it read** (§10) is each table and version, the key columns, their bytes, and the bound that cut it: the
  rows read of a sampled table, or its time.

### An item's published labels (#163)

A publish's table is one more table someone may write, so what reading one item's labels holds is bounded by nothing its
writer says or shapes: not its cells' average width, and not its size on disk, since a repeated text compresses to nothing.
Measured 2026-12-25 on pylance 15.0.0:

- **Lance decodes a batch whole before it cuts a cell**, and `batch_size_bytes` divides a batch only once it is decoded. So
  labels come one a batch (`workbench.lancekit.cells`, § A few rows' cells), and at most two labels' cells are held whole: 64 labels of a 40 MiB text each, 0.25 MiB on disk,
  held 78 MiB so and 5,155 MiB in one batch.
- **Lance fetches all it is asked for of a file before the first batch comes**, whatever `io_buffer_size` says, and holds up
  to 1.6 times that. A read fetches no more than its files hold, a size the manifest has, so labels are asked for together
  only while their files take 32 MiB. Past that they are read in the pod's one scan slot (503 and Retry-After where it is not
  free in their turn), together up to 144 MiB, and one label at a time from a file larger still. A file counts as the bytes of the
  columns read that have no fixed width, where those are fewer.
- **What one label can still hold is its own cells, twice over**: nothing says how long a cell is before it is read. 16 labels
  of a 40 MiB text each, among 2,000 small ones, took +1,484 MiB and now +304 MiB, 222 of which are the answer and what
  Lance's own session keeps within its bound.
- **It costs a label about a tenth of a millisecond**: an item of 5 or 50 labels is as fast as in one batch or faster, for it
  asks the store less often, and one of 1,000 takes about 90 ms more on the 20 ms store and 150 ms more on the disk
  (`docs/PERFORMANCE.md` § An item's published labels).

The labels are found by a scan of the publish's keys, 16 files at once while all the keys take 64 MiB on disk, and past that as
many as hold 64 MiB of them, each counted as the largest. That bounds what the scan fetches; what it decodes is a batch of
keys, as in every filter's scan (§6.1).

## 7. One budgeted Arrow store in the page, with labels as a layer (WB-158)

Every data answer the page reads (§5) is decoded once, by one module, `frontend/packages/arrow/src/store.ts`, into
an **entry**; panels, canvases and the GPU read entries and nothing else. The oxlint rule in `frontend/.oxlintrc.json`
refuses apache-arrow's IPC readers (`tableFromIPC`, the `RecordBatch*Reader`s, `MessageReader`, `Message`) in every file
of `app/` and `packages/` but that one. JSON control answers stay outside it (`query` in `#lib/reads.svelte.ts`).

**An entry's identity** is its kind, its address and its version (`store.ts:322`, the key `kind address @version`). The
kind names what the answer is (`table-rows`, `labels`, `atlas-points`, …); the address is the request's URL (a POST's URL
and body); the version is the answer's ETag where the door sends one. The ETag is used: the viewer and search key every
data answer by the versions of the tables it read (§6), and a Lance version is never written again once committed, so
an answer under the same ETag is the same rows and its entry is reused without decoding (`store.ts:321-330`; the
store's `decodes` count does not move). The
browser still revalidates (`Cache-Control: private, no-cache`, §6) and still reads the body, from its HTTP cache on a
304; what the store saves is the decode and the second copy. An answer with no ETag (a POST: the lasso, an image search,
a person's own query) is an entry of its own each time. A newer version of the same kind and address supersedes the older:
dropped at once when no view holds it, else when the last view lets go (`store.ts:420-439`).

**A view holds an entry with a handle released on unmount.** `stored(...)` (`#lib/reads.svelte.ts:278`) builds the
same reads `query` does, and its `current` and its `then` subscribe the reading effect through Svelte's
`createSubscriber` (`reads.svelte.ts:113-145`): while any effect reads the answer, the entry is held
(`store.hold`, `store.ts:360`, an idempotent release); when the last one is torn down (a panel unmounted, a read
replaced), it is released, and a released entry is evicted only past the budget. Between an answer's admission and
its reader's first hold (a canvas's engine starting between its read and its attach, a read's value set before a view
subscribes) the admission's claim stands for that hold (`#claim`, `store.ts:376`): the first hold takes it over, and an
entry nobody took up is an ordinary unheld one after `CLAIM_MS` (30 s, `store.ts:40`), so nothing admitted for a reader
on its way is evicted before it holds it. Two panels showing the same data make
the same read (`stored`'s instances, keyed by their arguments) and hold the same entry: one copy. A value kept outside a
reactive read (a closure, a module variable) is not a hold; once its entry is evicted the value lives on and is no longer
counted.

**Bytes are counted by the body, not by copying slices out of it.** arrow-js decodes without copying: a message body is
a view on the bytes read when it is 8-byte aligned (`frontend/node_modules/.bun/apache-arrow@21.2.0/node_modules/apache-arrow/src/ipc/message.ts:60-70`), and every column's buffer is a
`subarray` of that body (`frontend/node_modules/.bun/apache-arrow@21.2.0/node_modules/apache-arrow/src/visitor/vectorloader.ts:174-176`); `Table.slice` returns batches over the same data
(`frontend/node_modules/.bun/apache-arrow@21.2.0/node_modules/apache-arrow/src/table.ts:285-290`). So any column of an answer keeps its whole body alive, and an entry counts each distinct
`ArrayBuffer` under its columns, dictionaries and children once (`store.ts:100`), plus what was derived from it
(`Entry.derive`, a decoded GPU array, counted by its byte length). Copying small slices out of large bodies was measured
and is not needed: on tv2~ (2026-12-05, the local stack below) a page of 24 documents is its own 4,376-byte answer, and
the store counted 4,376 bytes for it; the 145,175 atlas points are one 5,977,456-byte answer, counted as 5,977,456; a copy
of 24 rows out of either (`tableToIPC` of a slice, read back) cost 0.18 and 0.40 ms. No view holds a few rows of a large
body: every view reads an answer sized for what it shows (a page, a row, a turn list), so the body is the right unit.

**The budget** is 256 MiB (`DEFAULT_BUDGET`, `store.ts:35`), chosen from the readings in `docs/PERFORMANCE.md` (§ The
page's store): the heaviest page read, tv2~'s explore page with its atlas, held 10.2 MiB, and the item of 5,000 shapes
1.65 MiB; the budget keeps about 25 such pages read back without a request. Past it the store evicts the entries no view
holds, the least recently used first (`store.ts:443-451`; a read through `latest` or `admit` is a use), and never one a
view holds: a page whose held entries alone exceed the budget is over it until they are released. `perf=1` reports the
budget, the bytes, the entries (held, and of each kind), the decodes and the evictions (`frontend/packages/gpu/src/perf.ts`, the chip
`StoreReadout.svelte` on every page).

**GPU buffers are derived from held entries and rebuilt through the same path.** A canvas's GPU buffers are uploaded
from props that come from entries its panel holds (the atlas's points, `atlasPointsOf` through `Entry.derive`; the
labeling canvas's columns from its label layer). A canvas sets its GPU work up in `ready`, at open and again on the
device made after a loss (`frontend/packages/gpu/src/core/surface.ts:133-158`; the atlas's `ready` uploads from its props,
`frontend/packages/atlas/src/gpu-scatter.svelte:713-728`). An entry a view holds is never evicted, so a rebuild after a device loss reads
the same entry; an entry evicted after its view let go is read again (a request, revalidated) when a view asks for it,
and its buffers are uploaded again through the same `ready` path.

**A task's labels are a layer entry per (task, revision).** The labeling, time and text canvases read a unit's work as
an entry of kind `labels` at the draft's revision (`readLayer`, `#lib/api/annotations.api.ts:90`), held by the canvas
controller while the unit is open (`_holdLayer`, `#lib/canvas/controller.svelte.ts:400`). Unsaved edits are the
controller's own delta drawn over that layer; the layer does not change under them. After a save (or another person's
save arriving), the controller reads only what changed since the revision it holds: the annotator's `?since=<revision>`
(`services/annotator/src/annotator/annotations/wire.py:49-69`) answers the rows that differ from that revision's, the
ids gone in the schema metadata `deleted`, and the revision in `X-Annotations-Version`. `store.moveLayer`
(`store.ts:338-355`) replaces the changed rows where they stood, drops the deleted, appends the new (`mergeLayer`,
`store.ts:137`, which copies no row: the moved layer's batches are slices of the base's and the change's, and the Table
constructor (`frontend/node_modules/.bun/apache-arrow@21.2.0/node_modules/apache-arrow/src/table.ts:149-151`) takes them because their schemas compare by names, nullability and types, not
metadata, `frontend/node_modules/.bun/apache-arrow@21.2.0/node_modules/apache-arrow/src/visitor/typecomparator.ts:99-120`), and keeps it as the entry of the new revision; the base is
superseded. Past
64 batches the layer is written afresh into one body so it does not fragment. A revision the history no longer keeps
answers 404 and the layer is read whole. A past save (the history panel's comparison) is kind `labels-past`, so it never
supersedes the open layer.

**Sign-out drops the store.** The store is in the page's memory only: nothing of it is written to IndexedDB, OPFS,
localStorage or sessionStorage. When this tab drops its tokens (a sign-out here, or one in another tab,
`#lib/auth.svelte.ts:116-125`), `store.clear()` drops every entry; a view still on screen keeps what it shows until it
reads again, on the next person's credential.

Not covered:

- A value kept outside a reactive read is not a hold (above).
- An answer under a matching ETag is still read from the HTTP cache; only its decode is saved.
- A check read of a unit's work (whether a lost save landed, its proposals, a text's own rows, whether it is as it was
  at a revision) moves the layer the store holds (`layerNow`); where no canvas holds one it reads the work whole, and
  that entry is unheld.
- Gesture answers (the lasso, an image search, a person's own query) have no ETag, so each is an entry of its own, held
  while shown.

Pinned by `frontend/packages/arrow/src/store.test.ts` (the eviction order; an admitted entry kept until its first
hold or its claim lapses; a layer moved with no row copied), `frontend/app/src/lib/reads.test.ts` (a failed read no view
watches is not kept), `frontend/app/e2e/plain.spec.ts` ("the page’s store holds one copy of a page …, and a revalidated
read of it decodes nothing again"), `frontend/app/e2e/canvas.spec.ts`
("the item's labels are one layer of the page's store …") and the `since` read in
`services/annotator/tests/test_annotate_versions.py`.

## 8. Large reads: found, then fetched, as chunks whose ids never change (WB-159)

The atlas's points and a recording's rows are read in two steps, option C of §2 over Lance's own fragments. **Find**
answers a manifest, one Arrow row per chunk; **fetch** answers one chunk by its id. The page fetches the chunks its view
needs, within a byte limit, and gives up those that leave the view (`@workbench/arrow`'s `chunks.ts`).

**The server half is a library, `lance_atlas`** (`packages/lance-atlas`, #94): over a Lance dataset its caller opened and
the columns of a space, `Atlas` plans the manifest, checks an id and reads its chunk, reads the sample at a version, and
counts a column's distribution (§8.10), and its answers are the bytes on the wire. It holds no credential, authorizes
nothing, keeps nothing and speaks no HTTP, and imports nothing of the workbench (an import-linter contract), so another app
serves the same atlas over a table it opens itself (`examples/atlas`). The viewer adds what is the workbench's
(`viewer/services/atlas_reads.py` and its doors): the caller's own open, the descriptor's roles as the space's columns, the
kept answers and tags, the read summary, and its problems. A recording's chunks stand on the same
`lance_atlas.chunks`; what they read and encode is the viewer's (`viewer/api/v1/endpoints/chunks.py`).

**The browser half is a package, `@workbench/atlas`** (`frontend/packages/atlas`, #94): the map, its points put together
from the manifest, the chunks and the sample, and what the reader did to it. It takes a point source, an Arrow manifest
and chunks or points in memory, and gives back the selection and the point pressed; beside the map it lists a selection
(`Gallery`) and sets it beside all the points (`Statistics`, §8.10); it fetches nothing but what the source
gives and names no service, no dataset and no Lance (its README lists the columns; `frontend/.oxlintrc.json` holds the
boundary). It stands on `@workbench/arrow`, the page's store and the chunk reader (§7, §8.7), and `@workbench/gpu`, what
every canvas shares. The workbench adds what is its own in `frontend/app/src/lib/atlas/DatasetMap.svelte`: the doors, which projections
are built, the rows of a selection, items' names and pictures, and the panel's words. A plain table's atlas is the same
map over points in memory.

The library is Python, by measurement (2026-12-26, pylance 15.0.0, the scale reading's datasets on the disk with their files dropped
from the page cache, the code run once before; medians of 5, on a machine under a load of about 9):

| | 1M rows, 1 fragment | 1M, 500 fragments | 10M, 10 fragments |
|---|---|---|---|
| manifest, all of it | 1.1 ms | 9.4 ms | 3.3 ms |
| chunk, of which Lance's read | 5.6 ms, 3.3 | 3.7 ms, 2.3 | 5.4 ms, 3.0 |
| sample, of which Lance's read | 34 ms, 29 | 188 ms, 181 | 84 ms, 59 |

A manifest is two thirds or more Python (hashing ids), and all of it is under 10 ms; of a chunk some 40% is not Lance's
read, half of that Arrow's and numpy's kernels: at most 2.4 ms a chunk is there to win, before a store's own latency or
the network. What Python does cost is readers at once: one process answers about 340 cold chunks a second (some 185
MB/s) where Lance's read alone does 1,500. A chunk is read once a pod and kept by its id, there and in the browser, so
that bound is not what a reader waits on; many people opening different large spaces cold at the same moment is what
would make a Rust read path worth its keep.

### 8.1 What a chunk is

A chunk is a run of one fragment's live rows, read as one column group. A fragment is Lance's own unit of a table's rows:
a `uint32` id assigned incrementally from the dataset's maximum, one or more data files, and at most one deletion file of
0-based row positions (Sjöbod's `lance_docs/lance/format/table/index.md:109-114`, `index.md:207-226`). Fragment ids are
never reused (`transaction.md:759`). A data file is named from a fresh UUID and never written again (`layout.md:192-199`);
each deletion file is new, named by fragment, read version and id, or held inline in the manifest (`layout.md:203-214`).
An append adds fragments and changes none (`transaction.md:89-92`); a compaction writes its rows to new fragments under
newly reserved ids (`transaction.md:225-229`); an update either deletes rows in place and writes them to new fragments or
rewrites columns within the fragment (`transaction.md:410-412`), which gives it new data files.

A chunk's range counts the fragment's **live** rows, as pylance's fragment scanner reads them: measured on pylance
15.0.0, after row 1 of a five-row fragment is deleted, `fragment.scanner(offset=1, limit=2)` reads rows 2 and 3.

### 8.2 The chunk id

`sha256` over, in order: the encoding revision (`CHUNK_REVISION`, the digest of what a few fixed rows' chunks hold, which a
test makes again, so the ids change with what the code puts in a chunk and only then), the table's identity as an answer's key names it (§6:
dataset, qualified table name, location), the fragment id, the fragment's marker (each data file's path, `base_id` and
the field ids it holds; its deletion file's `read_version`, `id`, `file_type`, `num_deleted_rows`, `base_id` and `path`,
an inline vector by its bytes' sha256, or none), the Lance fields the group reads (each column's field id, its
children's and its type), the row range `[start, end)`, and the column group (its name and its columns, each with the role it is read for); the first 32
hex characters (`lance_atlas.chunks.chunk_ids`). The fields are there because a rename or a reorder keeps a field's id
(`lance_docs/lance/format/table/schema.md:398-399`) and is a schema-only change that writes no data file
(`transaction.md:315-333`): two columns swapped by name read other values from the same files, and only the ids their
names resolve to tell the chunks apart (measured on pylance 15.0.0: after `alter_columns` swaps `a` and `b`, `a` reads
what `b` held, under the same files). A type replacement mints a new id (`schema.md:401`). Each part is what fixes the chunk's bytes, and nothing a commit to another fragment
moves: an append changes no existing id; a delete on a fragment gives that fragment's chunks new ids (its marker
changed); a compaction drops the old fragments, so their ids are simply not listed again. A table made again at the same
place restarts its fragment ids but writes new UUID data files, so no id repeats.

Data overlay files would add files to a fragment without the fragment's id changing; they are experimental and "not yet
supported in any library" (`lance_docs/lance/format/table/index.md:253`, `data_overlay_file.md:5`). Were they adopted,
they would belong in the marker.

### 8.3 The manifest

One Arrow stream, one row per chunk, in the table's scan order:

| Column | Type | |
|---|---|---|
| `id` | `utf8` | the chunk id (§8.2) |
| `fragment`, `start`, `end` | `uint32` | where its rows lie: the fragment and the live-row range |
| `rows` | `uint32` | the rows it reads; an atlas chunk's points are at most these (a row with no position is no point) |
| `group` | dictionary | the column group it is read as |
| `bytes` | `uint32` | its body's bytes before it is compressed, which the page budgets its in-flight fetches by: for an atlas chunk an estimate, `POINT_BYTES` (40) a row, from 36.1 bytes a point measured on the scale reading's datasets and 41 on the owner's corpus |
| `min_x`, `min_y`, `max_x`, `max_y` (atlas) | `float32`, nullable | the box its points lie in, from the table's zone maps (below); null where it keeps none |
| `t_start`, `t_end` (recording) | `float64` | the time its rows span |

**The atlas's manifest reads no row.** Its spans are planned from what the table's manifest already records of each
fragment, read by the caller's open: the physical rows less the deletion file's `num_deleted_rows`
(`lance_docs/lance/format/table/fragment_metadata.md`; `lance_atlas.chunks.live_rows`, measured on pylance 15.0.0 to read no
data or deletion file, with a fallback to counting where a deletion file records no count). A chunk's box comes from a
**zone map** where the table keeps one on the space's x and on its y (`create_scalar_index(column, "ZONEMAP")`): one row
per zone of 8,192 rows with its min and max, read from the index alone (`dataset.stats.zone_statistics`); a chunk's live
rows lie within the physical rows from its start up to its end plus its fragment's deletions, and the zones over those
bound it (`lance_docs/lance/format/index/scalar/zonemap.md`: a zone's bounds may be wider than its values, never
narrower). A fragment the index does not cover (appended after it was built), a zone with no bound or a bound that is no
finite number (a date's) leaves the box null; measured on pylance 15.0.0, 1,230 zones of a 10,000,000-row column read in 4 to 8 ms. Where
the manifest gives no box, each chunk says its own box in its body's metadata (`min_x`, `min_y`, `max_x`, `max_y`, the
extremes as drawn), and the page keeps what it learns for as long as it holds the manifest. A box learned from a
chunk is not written back into the manifest, which is the same bytes for a table version whatever was read before it.

Metadata: the atlas's `space`, `version` (the table version it was planned at, which its sample is read at), `count`
(the rows in all), `whole` and `detail` (the viewer's settings `VIEWER_ATLAS_WHOLE_POINTS`, 1,048,576, and
`VIEWER_ATLAS_DETAIL_POINTS`, 131,072, which the chart sets from `media.viewer.atlasWholePoints` and
`atlasDetailPoints`: §8.9); a recording's `doc_id`. Each
chunk carries its own channel dictionaries, which the page reads into one list per channel as chunks arrive. The
manifest is version-keyed like every answer: ETag of the table versions it read, `private, no-cache`, 304 on a match
through `workbench.lancekit.answers` (§6), answered after the caller's open and before anything is counted or read; its
key also names the chunk size, the revision, `POINT_BYTES` and both settings.

### 8.4 The chunk size

`CHUNK_ROWS = 32,768`, chosen once on the server for every table and group. The atlas's points answer about 41 bytes a
point (§7's reading: 5,977,456 bytes for 145,175 points), so a full chunk is about 1.3 MB; the page keeps at most
`IN_FLIGHT_BYTES` (8 MiB: the five chunks of the owner's largest atlas in one round) in flight, and always lets one
through. A recording's rows are runs of
the fragment's consecutive live rows that are all the document's (from `_rowaddr`, `fragment << 32 | offset`,
`row_id_lineage.md:23`), split at the same size; most documents are one chunk per fragment their rows lie in.

### 8.5 Column groups

A group is read from the descriptor git declares, the roles a view already names, so no new field: an atlas space's
group `atlas:<space>` is its coordinates, the identity keys, its cluster and channel columns; a recording's group `parts`
is its keys, times, body, alignments and order columns. A descriptor that names none of a role reads none of it. A
descriptor that changes what a group reads changes the group's columns, and so every id of it.
On the wire a key field is the column `key:<field>` and a channel `channel:<name>`, beside the columns every chunk has (`x`,
`y`, `rowid`, `doc`, `cluster` where the space groups its points, a sample's `fragment` and `offset`). So a table may call a key
or a channel anything, `rowid` or `x` included, and the page reads each for what it is (`decodeAtlasPoints`); of two channels a
descriptor calls one name, the first is sent. The library's README has every column and its type.

### 8.6 Fetch: authorized as the person, kept by the browser

`GET /api/atlas/points/{chunk}?dataset&space&fragment&start&end` and `GET /api/doc-chunks/{chunk}?dataset&fragment&start&end`
open the table as the person, exactly as the manifest does (§1.0), and derive the id again from what that open lists
(`lance_atlas.chunks.require_current`): a fragment gone, a range past its rows or past a chunk, or an id that is not the range's
answers 404, and the page finds again. Only then is the chunk read, or taken from the pod's answers, where each built
chunk is kept under its id. A chunk id grants nothing: another caller holding it is refused by its own open (403).

A chunk is sent `Cache-Control: private, max-age=31536000, immutable`: its id fixes its bytes, so the person's browser
keeps it and a second view of it makes no request. The page names on it (`at=`) the version of the map's own table alone, so
a write to another table of the dataset leaves its address, by which a browser keeps it, as it was; where the viewer finds no such chunk by it, since what describes the map is on another table
and has changed, it is asked for at every table's version. `private` keeps it out of every shared cache.

A kept chunk outlives a sign-out and a revoked grant in the browser's HTTP cache: §7's sign-out drops the page's store,
not the browser's cache, and §6's revocation is judged per request, which a cached chunk never makes. That is accepted,
and bounded: every chunk is reached only through a manifest, which is `no-cache` and so revalidated as the person on
every use (a revoked caller is refused it, and a new person signing in on the same browser profile reads their own
manifest, whose ids they must hold to name a kept chunk); the bytes are what that person was already shown on that
device, as any page a browser renders stays in its cache; and the browser's own controls (clearing its data, a private
window) drop them. What is not met: a person whose grant is revoked can still read, offline on that device, the chunks
they fetched before, until the browser evicts them.

### 8.7 The page

The store holds each chunk as an entry of kind `atlas-chunk` or `doc-rows-chunk`, keyed by its id (address and version
both the id, §7). A `ChunkReader` (`xapi/chunks.ts`) is told which chunks the view wants, in the manifest's order:
those the store holds are taken at once, the rest fetched while the bytes in flight stay within `IN_FLIGHT_BYTES`, and
one in flight that the view no longer wants is aborted; a failed chunk frees its bytes for the next and is not asked
again by that reader, and a 404 (a chunk its table no longer lists) reads the manifest afresh, once. A chunk its caller
already has (`has`) is neither taken nor fetched, nor counted against the bytes in flight.

The atlas's points live in `AtlasAssembly`'s arrays. A whole space's chunk entry is let go as soon as its points are
copied in; a sampled space's is held while its points are in the arena, and let go when the view releases the chunk or
when it found no free slot (§8.9). A let-go entry is the store's to evict, and a chunk wanted again is taken from the
store while it keeps it and else from the browser's cache (§8.6), with nothing asked of the viewer. A space within `whole` points is read whole: its arrays are sized to the
manifest's rows, each chunk written at its place in the manifest's order, so a point's index does not depend on arrival
order and a selection survives more points arriving; a point not yet arrived is not drawn and not picked. A space past it
is drawn from its sample first (§8.9). The atlas tells the reader the view's box on each camera move (`gpu-scatter`'s
`onView`). Where the manifest gives no box, the camera is fitted to what the points arrived so far bound, and refitted as
that grows until the reader moves it. Arrived chunks are shown together in the next task, a whole space's at most every
250 ms (each showing recolours every point held: about 150 ms at 1,000,000 points on the scale reading's machine), and
only their points are bucketed for the hover, keyed for the cross-filter and written to the GPU's position buffer
(`writeBuffer` at their offset). A load superseded while it waited for its manifest starts nothing. A recording reads
every chunk of its document and puts their batches together in the manifest's order with no row copied.

### 8.8 Compaction

A compaction writes new fragments (§8.1): the next manifest lists their chunks under new ids, and the old ids are not
listed again. A page still holding an old manifest that fetches an old id gets 404 and finds again; nothing is
invalidated, because nothing needs to be.

Not covered:

- A recording's chunks overlapping in time are put together in the manifest's order (by `t_start`), each sorted within
  itself; rows of two chunks are not merged by time.
- A recording's chunk entries are let go when its manifest's entry is; they are counted under the store's budget meanwhile.
- A search filter is projected again onto the points that arrived since it was set. A selection is by index while the
  points it was made on are shown; when the same space is assembled afresh (a new manifest read, its chunks arriving in
  another order or into other slots of a sampled space's arena), it is carried by its rows' identity keys, and a hidden
  category by its label, never by a code, which is given in the order labels arrive.
- Search hits, lasso selections and other gesture answers are not chunked: they are bounded by the request.

### 8.9 A space past what a page reads whole: a sample first, detail for the view

Read whole, the atlas of 10,000,000 points did not open: its manifest built every chunk to know its box (9.6 s on the
scale reading's machine, past the page's 8 s read timeout), and the page's arrays sized to every point took about
530 MB, past its 256 MiB store (`docs/PERFORMANCE.md` § The data path at scale). Past `whole` points the page draws a
**sample** first and fills in **detail** for the view:

- **The sample.** `GET /api/atlas/sample?dataset&space&version` answers, at the table version the manifest was planned
  at (its `version` metadata), the rows at `SAMPLE_POINTS` (20,000, the plain-table
  atlas's bound) evenly spaced live positions in the table's scan order, read through Lance's random read
  (`LanceDataset.take`, `lance_docs/lance/guide/read_and_write.md` § Random read), encoded as a chunk is, with each point's
  `fragment` and live-row `offset`, and `rows` (the rows it was drawn from) in its metadata. Read at the manifest's
  version, each point's fragment and offset name a chunk that manifest lists whatever was committed between the two
  reads; a version the table no longer keeps answers 404, and the page finds its chunks again. It is version-keyed like
  the manifest (`private, no-cache`, 304 on a match), so one version always gives the same sample, and it is read as the
  caller like every door. Measured on the disk: 99 ms at 10,000,000 rows, 1.3 MB.
- **Marked as a sample.** The map's toolbar says `<drawn> of <rows> pts` and a `sample` badge whose title says a sample
  of the total is shown; a selection's count says it is among the points shown, a sample of the total
  (`<n> selected of the points shown, a sample of <rows>`), and the rows it lists are those points' rows.
- **Detail.** The assembly's arrays hold the sample and an arena of `detail` points, cut into slots each the size of the
  manifest's largest chunk (32,768 points at the chunk size: 4 slots). A slot fits any chunk, so a chunk the view wants
  always finds one once the chunks it left are released, whatever sizes were held before (a fragment's last chunk is
  short, and a row with no position is no point); a chunk that arrives while every slot is held by chunks the view still
  wants is written nowhere and its entry let go, to be read again when wanted. The view wants the chunks whose box
  meets it, ranked by how many of their sample points it holds (equals in the manifest's order), as many as the arena
  has slots; so where a table's rows lie in spatial order a zoom fills the view whole, and where they do not (rows in document
  order: every chunk spans the plane) the chunks that add the most points to it come first. One view always wants the same
  chunks, so a view returned to is drawn from the chunks it had. The view is followed once it has rested 200 ms. A chunk
  written into the arena hides the sample's points that are its rows (they are one run of the sample, which is in the
  manifest's order) and takes their codes off the legend; released, its room goes back to the arena, its points' keys and
  their place in a selection are forgotten, and the sample's points are drawn again.
- **What the page holds.** The sample's and the arena's arrays (about 150,000 points of 44 bytes or so each) and the
  entries of the chunks it read, which the store evicts past its budget: measured at 10,000,000 points, 14 MB after the
  load and 22 MB after a zoom and a pan away and back, of 256 MiB.
- **No frame held while it loads.** What held a frame past 100 ms at 10,000,000 points was, in a trace of the
  unminified build: making the app's GPU device (`requestDevice` holds the GPU process about 170 ms, and every frame the
  page renders meanwhile waits on it), the sample's decoding and the first showing in one task (112 ms), and the chunks
  that land together from the browser's cache keyed and written in one task (88 ms). So the device is asked for as the
  app starts (`hooks.client.ts`), the dot pipeline is compiled off the frame (`createRenderPipelineAsync`) when the atlas
  begins to read (`frontend/packages/gpu/src/core/pipelines.ts` `compileAhead`), the decoding and the first showing are tasks apart, a
  sampled space's chunks are shown one a task, and a point's identity key is made only when one of its document's is
  first looked up (`KeyIndex`: a search's hits, a selection, the ringed point; 8 ms for the first at 1,000,000 points,
  where a key of every point took 340). Measured after: no frame over 100 ms from the atlas's
  request at 10,000,000 points, cold or warm, the longest 79 to 87 ms. Whether a space is built (`/api/atlas/status`,
  which the atlas waits on before it asks its manifest) is answered by one row found, not by counting every row.

What is not met: a lasso or a legend's cluster over a sampled view selects the points drawn, never the rows of the whole
space it covers; the status says so, and a selection of every row in a region of a sampled space is not offered.

Pinned by `services/viewer/tests/test_large_reads_are_found_then_fetched_as_chunks_whose_ids_never_change.py` (manifest
then chunks, a small table one chunk, the sample's spaced rows and their places at its manifest's version; an append
keeps every id, a delete renews its fragment's; the manifest of a table with no zone map read with every data file gone,
and its revalidation; boxes from zone maps over a fragment's physical rows and none for an appended fragment; the cache
headers; a refused caller), `frontend/packages/arrow/src/chunks.test.ts` and `frontend/packages/atlas/src/points.test.ts` (which chunks
start, and past those its caller has; a chunk written at its place; a sampled space's arena, its boxes from the sample
and then from each chunk, and a wanted chunk finding a slot whatever sizes held the arena before),
`frontend/packages/atlas/src/atlas-state.svelte.test.ts` (what is hidden and selected carried across two assemblies of
the same points; a range let go dropped unkeyed), and `frontend/app/e2e/webgpu.spec.ts` ("the atlas draws its points …
keeps its chunks"; "the atlas fetches only the chunks in view …", whose chunk the store keeps and no view holds once
copied; "a space past what the page reads whole draws its sample at once …").

### 8.10 A selection's numbers

A page counts a selection's documents, clusters and channels from the points it holds, and names each selected item from
them too (its keys and its document's label), so neither asks the server anything. Two things it cannot count: a column
no chunk carries (a duration, a year), and rows it drew only a sample of. Of the second it says a share: a map past the
points a page reads whole holds a sample over all of it and, in the view, chunks whole (§8.9), so a sample's point is
weighed by the rows it stands for (`each`, the live rows over the sample's points, which the sample says of itself), and by
nothing where its own chunk is held, whose rows count one each (`standsOf`, `@workbench/atlas`). A selection keeps the
weights its points had when they were picked, so neither side's shares move with the view. On a table of 40,000 rows with
known shares, one in twenty sampled, every share stays within 0.01 of the whole's truth and 0.02 of a selection's across
the edge of a chunk held whole (`statistics.test.ts`). `Atlas.distribution` answers a column's spread: a number's column in 32 equal steps of its range (whole numbers in steps of whole numbers), any other
by its 50 most frequent values, over the whole table or over the selected points' row ids, the selection counted in the
steps or categories of the whole (`like`) so the two are drawn beside each other. It says whether the column holds whole numbers (`whole`) and the least and the greatest value met. What lies past those is counted
(`others`), as are rows with no value (`missing`); `read` of `rows` says how much was read, `gone` how many selected rows
the table does not hold, and `cut` each bound that left rows out: 65,536 selected points, 2,097,152 rows of a table's names (texts), 64 MiB of numbers or 16 MiB of
distinct names, 5 s. A read is made in steps whose every beginning is spread over what was asked of, and the bounds and the
app's own `check` are asked between them, so a step inside Lance runs to its end.

A text is counted by its first 200 characters and answered by them alone. Lance cuts it as it reads it, but holds two things
whole. One is the texts of a batch before it cuts them, so 64 are decoded at once, a batch at a time (`TEXTS_AT_ONCE`), whatever
their lengths. Measured 2026-12-26 on pylance 15.0.0 with the media image's allocator settings, on 40,000 texts of which 300
together are a million characters each:

| Texts decoded at once | Held at most | 10,000,000 topics | 10,000,000 titles | 10,000,000 bodies, no bound |
|---|---|---|---|---|
| 8 | 15 MiB | 19.1 s | 32.7 s | 49.4 s |
| 16 | 20 MiB | 8.9 s | 16.4 s | 25.9 s |
| 32 | 36 MiB | 4.5 s | 8.3 s | 12.9 s |
| 64 | 67 MiB | 2.4 s | 4.6 s | 7.1 s |
| 128 | 128 MiB | | 3.2 s | |
| 4,096 | 291 MiB | 0.5 s | 0.5 s | 2.0 s |

With batches decoded ahead of the one read the same texts took 128 MiB at 32 with four ahead, and 290 MiB with sixteen, so none
is. The other is what a scan fetches, compressed, before its first batch, so a step asks for as many rows as the table's own
statistics say fit 512 KiB of the column on disk. That is an average: where those 300 texts are random, and so not compressed,
300 MB of them lie in one place among very short ones and a read held 135 MiB (301 MiB in steps of 32,768 rows). A column of
texts all as long is read in smaller steps: 3,000 random ones of 100,000 characters held 17 MiB, over the table and by row id.

The most frequent names of a table need no more rows than that, so past 2,097,152 they are read in places of 8,192 rows whose
beginnings lie equally far apart over the whole table: 256 places or more, since rows often lie in the order of a topic. Of the
10,000,000 rows of the scale reading, read whole and so, the 20 topics are the same and each one's share within 0.01 of a
percentage point of its 5 % (0.04 in 64 places of 32,768). A name must be frequent to be told so: its 10,000 titles, each a run
of 1,000 rows and 0.01 % of the table, have no most frequent ones, and the 50 answered are only some that were met, at up to
0.05 % each.

The viewer's door is `/api/atlas/distribution?dataset&space&column&at`. `GET` answers the whole table's. `POST` answers the
selected points' alone: its body is their `rowids`, `of` and `like`, the whole's answer the page has and draws them beside, so no
whole is read for a selection, and one its time bound cut keeps the steps the page shows. At most 65,536 ids are read of a
selection, so no more are sent (past it 422): the page spreads them evenly over a larger one, `of` says how many it holds, and
`cut` says `rows`. A selection of rows held whole and of a sample's points is two reads, each part's shares then weighed by the
rows it stands for. A column is one the description shows of the map's items (a hit's fields, the
space's axes, cluster and channels); any other is a 400 in the same words whether or not the table holds it. Both open the table
as the person, at the version `at` names, where a row id of another version matches nothing and is counted `gone`; both read in
the pod's scan slot (503 with Retry-After where it is not free in their turn) and end once nobody waits. The whole is kept and tagged by its
table's version, unless its time bound cut it; a selection is kept nowhere. Read by the viewer over 10,000,000 rows,
the host's load at 7: 360 ms for a 32-bit number, 1.0 s for a topic, 1.4 s for a title and 0.3 s for the first of the bodies; 3 ms
once kept.

The page shows them with the package's `Statistics`: the groups from the points held, and one number at a time through this door,
the whole read once a column and version, the selection anew each time, a read given up when the selection changes. A busy
slot is waited for as `Retry-After` says; `cut`, `missing` and `gone` are words under the chart, and how many are selected is said only where each point stands for
itself. The numbers offered are those the description shows of an item that the map's own table holds (`numberColumns`), the
viewer's own rule. A plain table asks nothing: the
page holds the column its points are coloured by (`spreadHeld`), and not those they are placed by, whose values the answer
scales to the map.

Pinned by `packages/lance-atlas/tests/test_a_distribution_is_bounded_and_says_what_it_left_out.py` and
`services/viewer/tests/test_a_column_is_counted_over_a_map_and_over_the_points_selected.py`.

## 9. Per replica: what each pod keeps of its own (WB-169)

Every service runs two replicas or more (the chart's `replicas`, `availability`), the Gateway and each Service spread
requests over them with no affinity, and any replica serves any request: nothing a request needs lives only in the pod
that served the one before it. Read 2026-12-09 from the code at `9f6285fd`. What is shared, and through what:

- **The annotator's state** is its Postgres: a transition locks its rows there, and a publish or an export run holds a
  lease on its row, so two replicas never drive one run. What happens to a run whose replica stops depends on how it
  stops. A drain (a rollout, an eviction, `SIGTERM`) cancels the runs in flight, and each releases its lease on the way
  out (`annotator.projects.lakehouse.PublishDriver.close`): another replica's re-drive claims a publish at its next sweep,
  within about `ANNOTATOR_PUBLISH_REDRIVE_SECONDS` (30 s, jittered). A replica killed outright (`SIGKILL`, out of memory,
  its node lost) releases nothing: its publish waits for its lease to expire (`ANNOTATOR_PUBLISH_LEASE_SECONDS`, 300 s
  by default, `annotator.core.config`) and then for the next sweep, about five and a half minutes in all, since a sweep
  claims only a publish whose lease is absent or expired. **An export has no re-drive**: a run whose replica stopped,
  either way, stays stopped until a manager resumes it (`POST /projects/{id}/exports/{export_id}/resume`), which takes it
  up where its table stands once no run holds its lease (`ANNOTATOR_EXPORT_LEASE_SECONDS`, 300 s by default; a resume
  while one does is refused). The schema is applied by the release's migration Job alone; a pod
  checks the revision at start and changes nothing (`annotator.state.migrate.require_schema`, ADR 0042).
- **DPoP proofs** are recorded in the annotator's Postgres (`dpop_proofs`, `pkg/governed/proof_records.py`): a proof's
  first use is an insert the table's key refuses a second time, so a proof accepted at one replica of any service is
  refused at every other within its window. Each service records as a role of its own that may insert and sweep the
  proofs and read nothing else, on a login the secret store issues it; a proof whose first use cannot be recorded is
  refused 503, never let through. Pinned by `services/annotator/tests/test_a_dpop_proof_used_at_one_replica_is_refused_at_every_other.py`.
- **Live updates** reach every replica: each holds its own listening session on `annotator_live`, and a write through any
  replica notifies all of them at its commit (`annotator.live`). A stream ends when its replica drains, and the app opens
  the next, on whichever replica the Gateway picks. Pinned by `services/annotator/tests/test_a_projects_changes_reach_the_browsers_that_may_read_them.py`
  (`test_a_change_made_through_one_replica_reaches_a_stream_another_replica_holds`: the write made through an annotator
  in a process of its own, `tests/annotator_replica.py`, so only the database carries it).
- **Signed media links** are signed by the secret store's transit key and verified against its public versions, which
  every viewer reads from the store: a link signed on one viewer is served by any other (`viewer.services.signed_media`).
- **The descriptors people set** are rows in the annotator's Postgres; a reader's stated revision (`?descriptor_revision=`)
  makes whichever replica serves the next read check the row again (`pkg/lancekit/registry.py`).

What each pod keeps for itself, and what a second replica changes:

- **The answer store** (`pkg/lancekit/answers.py`, §6) and **the Lance sessions** (`pkg/lancekit/registry.py`, one a source) are per
  pod, each in the pod's one memory budget. An answer one replica built is built again by the other when a request lands
  there: two replicas build each answer up to twice and halve the hit rate of a reader whose requests alternate. Accepted
  (the owner, #89) until a shared cache (foyer) arrives with the read path's next step. Correctness is unchanged: every
  answer is keyed by its tables' versions.
- **Admission bounds are per pod**: the viewer's derived-view build slots and its one slot for a sorted or filtered page (`media.viewer.derivedBuilds`,
  `workbench.build_slots`), derive's decodes (`derive.decodes`), and the annotator's live streams (`live.streams`,
  `live.streamsPerPerson`). They bound one pod's memory and CPU, so N replicas admit N times as much in all; a person may
  hold `live.streamsPerPerson` streams on each annotator replica.
- **Search's rate limit is per pod** (`search.core.rate_limit`, 30 searches a minute per person, slowapi's in-memory
  store): N replicas allow a person up to N times that, as the Service spreads their searches. An exact bound across
  replicas needs a store they share.
- **Each process's key sets** (the OIDC verifier's, derive's of the cluster issuer, the viewer's of the transit key's
  public versions) are read by each pod on its own schedule: a rotated key is seen by each replica within the same bound,
  not at the same instant.

A volume a source reads from a claim (`sources[].claim`, the demo's `<release>-demo`) is mounted by every replica. On a
cluster of more than one node a ReadWriteOnce claim is attached on one node only: a volume pinned to its node (k3s's
local-path) schedules every pod that mounts it there, whatever the spread, and an attachable one leaves a replica placed
on another node unstarted. Spreading them takes a class that serves ReadWriteMany.

## 10. What an answer says it read (WB-229)

Every answer of the viewer and search that opened a table says, in one response header, what it read and what that cost
(`workbench.lancekit.read_summary`):

```
X-Read-Summary: {"door":"/api/documents","tables":[{"table":"lake~demo$corpus$documents","version":2}],
  "asked":"rows 1 to 24","columns":["doc_id","title","n_chunks"],"rows":4,"bytes":473,"ms":5.48}
```

`door` is the route's template; `tables` each table by its qualified name and the version read; `asked` the filter, the
order, the search or the page in words; `columns` the table's columns read; `rows` the rows of the answer; `bytes` what it
read of the store; `ms` from the request's arrival to its answer; `kept` (`{"ms","bytes"}`), there only when nothing was
read now, what reading the kept answer had cost; `cut` each bound that stopped the read or left rows out, by name and
value. A member with nothing to say is left out.

**A header, for every answer alike.** The Arrow metadata would do for Arrow alone (the topics, a tree, a profile are
JSON), and would put what one request cost into a body kept for all of them. A header is there on every answer, and the
body stays the same bytes under the same tag. It is ASCII (other characters escaped) and at most 2,048 bytes
(`MAX_HEADER_BYTES`): 8 tables, 16 columns, 240 characters of words, and one still too long gives up columns, then
tables, then words, counting what it left out (`more_columns`, `more_tables`). Same-origin reads need no CORS exposure;
the two services expose it to an origin a deployment names (`READ_EXPOSE_HEADERS`). The content security policy governs
no response header.

**A 304 carries none, and says so.** A browser puts a 304's headers over its stored answer's (RFC 9111 § 3.2; seen in
Chromium 2026-12-22), so a summary there would replace the one the copy came with. The tag proves the same tables at the
same versions, so the copy's own summary stands and is right, and the 304 adds `X-Read-Unchanged`, the milliseconds the
proof took, by which the page knows its copy was used. A chunk served from the browser's cache with no request at all is
told by its `X-Request-ID`, which is the read's that made it: the page sends each read with an id of its own.

**One place builds it.** A pure ASGI layer inside every other starts a record for the request (a context variable, which
the threadpool and `catalog.bounded` carry on) and writes it on a 2xx. What fills it in are the seams a read passes
anyway: the registry's opens name the tables, the one scan helper (`scan`, `scan_batches`) the columns and the bytes, the
Arrow encoder the rows, the answer store (§6) what a build learned. A build has a record of its own, kept beside its
answer and counted in the budget with it (`Facts.size`), so an answer kept or waited for is told whole. A door says only
what it alone knows: `asked`, and `cut` where its bound struck.

**What the bytes are.** What the request's scans asked the store for, as Lance counts it for each scan
(`scan_stats_callback`). Measured 2026-12-22 on pylance 15.0.0 against the store's own counter
(`io_stats_incremental`), alone and under eight concurrent readers of one open:

| Read | The scan's count | The store's |
|---|---|---|
| a page of 50; one at offset 120,000 | 10,936; 12,992 | the same |
| a filter with no index over 200,000 rows; a sort | 1,998,624 each | the same |
| rows by row id; a whole text column | 9,444; 6,722,520 | the same |
| a B-tree equality, its index loaded; again, in memory | 9,500; 2,544 | 44,002; 2,544 |
| a full-text search, its index loaded; again | 9,500; 2,544 | 1,767,205; 2,544 |
| a data file of 3,387 bytes, one column of it | 4,199, then 808 | 3,387 each time |
| `take`; a scan stopped at its first batch | nothing | 23,728; 6,715,860 |

The session's counter is not used, since it counts every request on the session; `analyze_plan` runs the scan a second
time (0.93 ms beside a page's 0.68). So the bytes are said only where every read of the request was a scan that loaded no
index, and otherwise the member is left out: an answer over a random read (the atlas's sample, a derived view, the
knowledge graph's build, a sort judged for the first time on a sample of its column), a blob or an index loaded. The last row but one is the one inexactness: a data file under one block
(4 KiB on a disk; 64 KiB measured on an S3 endpoint) is read whole whatever part was asked of it. An open's manifest reads
are in no count.

**What it costs.** 0.02 ms an answer to keep and write (273 bytes for the answer above's like), and 0.04 to 0.06 ms a
scan for its statistics.

**What it gives away.** Nothing the caller did not ask for or could not read: the tables this request opened as them, the
columns and words of their own question. A kept answer's cost says that it was read before, never by whom. No location, no
credential; a refused or failed request says nothing. It is written on the answer and nowhere else: neither the request
line, the telemetry nor the audit trail has it.

**In the page.** The fetch seam (`#lib/api/client.ts`) tells the tab's list (`#lib/api/read-log.svelte.ts`) of each read
of the two services as it is sent, answered, refused or given up: the last 500, in memory, emptied by a sign-out and by a
reload. The Load times panel lists the open dataset's, a gesture's reads (an atlas's manifest, sample and chunks sent within a
second of each other) as one line whose bytes are known only where every part's are, and a panel whose read took a second
or more says how long in its footer and opens the list from there.
Not listed: the annotator's doors, and media the browser fetches through a signed link.

Not covered: a door that answers from the dataset's facts alone (its facts, description, schema, filterable columns, the
list) opens no table and so says nothing of itself; the page names it and times it. Two that read manifests do say what
they read, with no bytes, which nothing counts: a table's history, and the facts as of a version (`?asof=`), which name
each table at the version answered, not at the latest it was found from. Tables opened on threads of their own
(`registry._opened_tables`, `history.as_of`) fill in the same record: each thread runs in a copy of the request's
context, and the copy holds the one record.

**A read sent again** (`#lib/api/client.ts`: nothing answered it, or the service said when to come back) is one line of
the list, its time the whole wait, which says that it was sent again and how often.

Pinned by `services/viewer/tests/test_every_data_answer_says_what_it_read.py` (the bytes against the store's own count,
kept, 304, cut, refused, bounded, and each described door's tables),
`services/search/tests/test_a_search_reads_the_versions_its_page_opened_at.py`, `#lib/api/read-log.test.ts` and
`#lib/read-list/list.test.ts`, and in the browser `frontend/app/e2e/reads.spec.ts`.

## 11. A person's own question: read-only SQL and Cypher (WB-231, WB-204, WB-232)

`POST /api/datasets/{id}/query` (`viewer.api.v1.endpoints.query`, `viewer.services.queries`, ADR 0049 and 0050) answers one
page of what a statement answers, for the Query panel. The body is `{"language", "text", "parameters", "offset", "limit",
"answer"}`: the statement is in no address, access log or browser history. `language` is `sql`, over the dataset's tables,
or `cypher`, over the graph its description declares (`graph`: its node types, relationships and the columns of their
tables, each called what the description and the tables call it). `parameters` is the value of each `$name` in the text, a
text with what it is (`text`, `integer`, `number`, `boolean`); the engine binds it, and it is written into no statement.
`at=` names the versions, as on every described read.

**Behind the gate, as the caller.** The dataset is resolved and opened as every read opens it. The statement's tables are
those of the dataset's it names, or those its graph is made of, each opened as the caller at its version; its process is
handed those locations, their versions and the storage options vended for them, over a pipe, and opens them again by
location. Any other name is one the engine does not find: a table the caller may not read, another dataset's, a path, a
URL, a function that reads files, the engine's catalog. They are refused in the same words, which name only tables the
statement was given. A table whose store gives no credential to hand on (one the service reads as itself) is refused by
name (`source`). A table made again under its name since is a 410, as anywhere.

**Media is read by no statement.** A blob column's cell names where its bytes lie, so one named in a statement is
refused (`media`), and one a `*` brings is left out and listed (`left_out`). Cypher that answers, counts or collects a
whole relationship or path, or a whole node of no one type, reads every column of their tables, so over a table that
holds media it is refused too, and told to ask for properties. A relationship's type that joins several pairs of node
types whose tables differ is the exception: its tables are read here with the columns they hold alike, none of media, so
it is answered whole, with those.

**What it refuses, each by a `reason` of a 422**, and where it is known the place in the text (`at`: line, column and
length, in characters from 1): `empty`, `statement` (SQL that does not begin as a read, Cypher that writes), `parameter`
(a `$name` with no value, or one that is not what it is said to be), `graph` (Cypher of a dataset with no graph, or with
a table of it gone), `names` (two tables alike but for their case), `source`, `plan` (its syntax, a name the engine does
not find), `media`, `run` (what a cell stopped: a division by zero, a text compared with a number), `deadline` (15 s,
its process killed 2 s after), `memory` (336 MiB resident), `bytes` (one row past 16 MiB) and `ended` (the process
died). A mistake in Cypher the engine tells in its own terms is told as the mistake, with what to write instead
(`viewer.services.query_refusals`); one it is not known to make is told in the engine's words, its types in plain ones.
The engine names no place for most mistakes in Cypher, so one is marked only where it is sure which word is meant. A
store that could not be read is a 503 that names no location.

**What it cuts.** 10,000 rows or 16 MiB of Arrow, whichever comes first: `cut` in the page and in `X-Read-Summary` (§10),
which says of a query its words, its page, its tables and versions, and no bytes, since the process's are not counted.

The engine is asked for one row more than the bounds let through: a `LIMIT` is added at the statement's end, or its own
lowered, a `LIMIT $n` by its value, to the fewer of 10,000 rows and what 16 MiB holds of the fixed-width columns of a
row as the engine makes it (`query_text.at_most`). A whole relationship of no one type is made with every column of both
its nodes, though it is answered by their ids, so such an answer is cut, and says so, before its own bytes reach 16 MiB.
Without the limit the engine reads ahead of what is taken: `SELECT *` over 145,175 rows of three 2,048-number vectors
held 2 GB for the 549 rows it answered, and with it 198 MB in 0.3 s (2026-12-22). It is never put around the statement,
since the engine drops an `ORDER BY` that stands inside another query. Two statements are run as they are written, and
may be stopped by their memory where another is cut: a union in Cypher, whose limit is its last part's alone, and SQL
that works its limit out, as `LIMIT 10 * 2000` does.

**Its pages.** The whole answer is one entry of the answer store (§6), keyed by the statement, its values and its tables'
versions, and a page is a slice, so turning one runs nothing. A replica that holds no such entry runs the statement again. For that
to be the same answer, the process is held to one CPU, on which the engine's plans run in one order
(`docs/PERFORMANCE.md` § On an object store), and an answer whose statement names no order is ordered by its columns (a list or a vector by a digest of it). For
the rest, each page names its answer (`answer`, a digest of its rows) and a later page's request carries it: other rows
are a 409 (`query-answer-changed`), never a page that quietly continues another answer. Two kinds of statement meet it:

- One that reads its rows in parts, which come in no fixed order: a union, and in Cypher a relationship walked either
  way or of several types, which is one to the engine. It may answer other rows where a `LIMIT` or a bound cuts them,
  where its `ORDER BY` leaves some tied, and where a list collects them: up to four answers to one statement, each run
  12 to 16 times over 20,000 relationships (2026-12-23). An `ORDER BY` that tells every row apart answers the same ones
  each time, where it stands before the list as well (in Cypher in the `WITH` before a `collect`, in SQL inside
  `array_agg`). A union in Cypher is ordered in each of its parts and never as a whole, so there each part takes a
  `LIMIT` too.
- One about the moment (`now()`, `random()`), whose runs are never shared and whose later pages only the pod that ran it
  holds.

The 409 says which it met and, of the first, that remedy in the statement's own language.

**What an answer in Cypher draws** (`POST .../query/graph`, `viewer.services.drawn_answer`). The engine says of each
column of an answer what it names of the graph: a node's key; a relationship's two keys, and its type where one alone is
possible; a path. The rest is read from its plan: which of several types a relationship may be of, and whether it is
walked either way, followed back from the `RETURN`, since a `WITH` lets a name go that may be used again. The nodes
those name are found by their keys in the graph the pod keeps (§6), which holds their names, their types and which way a
relationship goes, and are answered as the subgraph's, in the order the answer's rows name them, at most 500. Where the
answer names relationships between them, by a variable or along a path, those alone are drawn, each the way the row has
it; where it names none, every relationship among its nodes is, and the drawing says so (`every`). The passages it names
are not drawn; they are what its rows are listed by (`POST /api/graph/rows`). It runs nothing: the answer is the kept
one the pages are of, or run again as a page's would be, under the same digest.

What a row does not say is drawn as all it may be. A relationship of a type the statement gives is answered by its two
nodes' keys alone, so one walked either way (`-[r:KNOWS]-`) is found whichever way it goes, and where the statement
leaves several types possible, or several pairs of node types of one, whose tables name their keys alike, each that
joins the row's two nodes is drawn. Relationships of one type from one node to another are one line, of all of them,
whichever a row names.

**What it takes.** One derived build slot (§6), 503 with Retry-After while none is free. The process may hold 336 MiB of
the slot's 352, and its answer the other 16. Its bound is judged every 10 ms on what is resident.

**Cancel** is leaving: a request nobody waits for has its process killed, and the slot is free again at once. Two people
asking the same statement of the same versions as the same caller's key wait on one process, which ends when both left.

**The trail** (`dataset.query`) names who, the dataset, the tables, the language, how it ended (an unforeseen failure by
its class) and a SHA-256 of the statement, never its text, which may hold a name searched for, nor its values. Neither
does the service's log: the engine's words repeat what was typed and what a cell holds, so of a store it could not read
it says where the tables lie and why in words of its own, and of a process that died how it ended.

**The panel** (`#lib/dock/panels/QueryPanel.svelte`, `#lib/query`). What is written, running and answered is kept in one
module across the dock's remounts, each language its own, and per dataset while the page lives. A busy viewer's 503 is
waited out as every read's is (`#lib/api/client.ts`), inside the running time shown. Kept in the reader's browser, per
person and dataset, are the last 50 queries run: the text, its values, how it ended, when and how long it took and how many
rows it answered, never a row (`query/history.ts`). A query saved by name is part of a saved view, whose
link holds those the view had when it was shared (`query/saved.ts`, at most 20 a view); it runs as whoever opens it. The questions the panel offers in Cypher
are written from the graph the description states (`questionsOf`, `query/cypher-text.ts`), each value a person fills in a
`$name`; `query/demo-questions.json` holds the demo graph's, which the viewer's suite runs.

Pinned by `services/viewer/tests/test_a_dataset_is_asked_in_read_only_sql.py`,
`test_a_datasets_graph_is_asked_in_cypher.py` and `test_an_answer_in_cypher_is_drawn_as_the_graph_it_names.py`, the offered
questions by `test_the_demo_datasets_open_through_the_viewer.py`, and, in the browser, `frontend/app/e2e/query.spec.ts` and
`query-graph.spec.ts`.
