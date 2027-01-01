# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

**The workbench: explore, search and annotate the datasets in a Sjöbod lakehouse, and read any Lance data beside it**, as
one product (FiftyOne-like). Its parts:

- **explorer**: the viewer, search, and a dataset's views in the app;
- **annotator**: the annotator and its UI, with assist asking the deployment's model endpoint;

**It reads the sources a deployment declares, and is a client of Sjöbod, never part of it** (owner, 2026-11-16: "as a client
for Sjöbod, or without Sjöbod with lance-namespace or a Lance table directly"). The sources are one declaration in git
(`workbench.sources`; the chart's `sources`, the local stack's `scripts/local-sources.json`), each a name and a kind:
`sjobod` (a lakehouse by its catalog's REST door, at most one), `namespace` (any lance-namespace implementation and its
properties, through `lance_namespace.connect`) or `tables` (a bare `.lance` table or a directory of them, read as a V1
directory catalog with the manifest off). A dataset is a namespace of a source that holds tables, at any depth, and its
id is `<source>~<namespace>` (`lake~acme$corpus`, `scans~`). **Everything Sjöbod-only sits behind the `sjobod` kind** and
nothing else: the person's lakehouse token (never sent to another source), the `x-lance-originator` and `x-sjobod-*`
headers, the warehouse-first id rule, and publish. Every other source is read-only and read with no
token, through `workbench.lancekit.confined.ConfinedNamespace` (only the names it lists, only under its declared
locations, on its declared storage options). **What is labelled** (owner, 2026-11-17: "Only if marked"): a lakehouse's
datasets always; any other source's only when git marks it `annotatable: true` (`workbench.sources.annotatable`, the
one function the send door, `annotator.corpus.resolve`, the default-dataset check and the app's send gate read, through
the descriptor's `read_only` reason "<the source's title> can be read here but not labeled: whoever runs the workbench may
allow labeling it"). Its items record at send, like a lakehouse's, the table they were read from (one of those their
dataset's searches list, by the sender's word, else the default search's) and the version of it; the canvas and a page
of a project's items read an item's row in that table again (`POST /api/atlas/chunks/by-key`'s `table`); and a publish names only the
lakehouse's tables as lineage inputs while every published row names its item's table and version (`item_table`,
`item_table_version`). **Work in progress is the annotator's own** (owner, 2026-11-17: "Postgres
until publish"): the labels people make live only in its Postgres, in each task's draft, until the project is published;
the lakehouse is written once, at publish, through the catalog's doors. So labeling needs no lakehouse at all (a
deployment with no `sjobod` source, or one read from a directory (`dir`), labels any source marked annotatable, and its
Publish screen, disabled, and its door say there is nowhere to publish to: `AnnotatorSettings.nowhere_to_publish`), and the workbench holds no write grant in a lakehouse while people label. **Who reads what:** a lakehouse read as the person decides every read itself; every other
source, and a lakehouse read as the workbench (`identity: service`), is decided by the workbench's own OpenFGA, `reader`
on `source:<name>` from the source's `readers` in git (`workbench.media.source_gate`; none means nobody), which the
viewer, search and the annotator each ask: the request's caller carries the answer (`source_gate.admit`) and every read
checks it as it resolves its source (`workbench.sources.require_admitted`). What Lance read of a source is shared by all who read it, a person's authority never (ADR 0051): each opens every table as
themselves, on their own token and key, under a random id of the open's own (`workbench.lancekit.catalog.OpeningNamespace`), and
a request asks once, of all its tables together, whether each is still the same table and theirs to read
(`workbench.lancekit.one_read`). A service that signs people in refuses to
start beside such a source without that store, and beside a `sjobod` directory stand-in read as nobody
(`workbench.media.config.GovernedMediaSettings`), so only sign-in off lets every check allow. **The datasets list**
(`GET /api/datasets`, `workbench.lancekit.registry.DatasetRegistry.survey`) walks every source at once on the caller's own
read and answers within 5 s (`DISCOVERY_DEADLINE_S`, inside the app's 20 s read timeout) with every source that answered,
one that did not listed as far as it had answered and saying why (`unanswered`); a person has one walk of a source
holding a slot, which their later lists read, a source at most 8 people's at once (`SURVEYS_PER_SOURCE`), and since
pylance's REST client bounds no call, a walk gives its slot back 10 s past its deadline (`SLOT_GRACE_S`) and its thread
is counted abandoned, and logged, until it ends; at 8 abandoned no new walk of the source starts (`ABANDONED_PER_SOURCE`)
and it is named as not answering until one ends (`docs/DEPLOY.md` says when to restart): a catalog that never answers
holds at most 15 of a pod's threads. No source
names a credential: properties and storage options are an allow-list (`workbench.source_keys`, the chart's copy in
`chart/files/source-keys.json`), and every id segment a request names is checked (`workbench.source_names`). Every blob is
opened in one place (`workbench.lancekit.blob_reads.open_blob`): an External blob, a row naming its media outside its
table, is read only under a location its source declares (its tables' own, or a `media` entry's), else refused 403 by
name before a byte is read; a local one is read by the viewer's own reader, never Lance: opened from the top declared
location it lies under (one under no other), whose own path may be reached through a link, then one component at a time
with `O_NOFOLLOW` (`workbench.lancekit.walk`), so no link on the way to a file a row names is followed, and only a
regular file is read; a source's `media` (each a `prefix` its tables name and the `location`, local when it moves anything, never `/` nor near a credential mount, that
media is read from now, the first match applied) says where media that moved lives; and a file not where its row
resolves to is a 404 naming where it was looked for, on every door, the player showing it. A table whose manifest
registers a storage base outside those same locations is refused at its open (`workbench.sources.require_bases_declared`;
a lakehouse's bases only on its own store). What Lance
itself opens inside a table (its manifest, data files and blob sidecars, in the table or an admitted base) is read as the
filesystem gives it, links included: a writer with file access to a local source's storage is trusted not to plant
links, an operator's requirement (`docs/DEPLOY.md`). A dataset's descriptor is, in this order, the deployment's file
(`WORKBENCH_DESCRIPTOR_DIR`), the one a person set (`workbench.descriptors`), or the pipeline's `lance_media.descriptor`
stamp (ADR 0048; `workbench.lancekit.registry.applying` decides it in every service, after the caller's own opens): an
override of a stamp is the workbench's own record, starts from the stamp's answers (one described again, from its own,
a part its tables lost kept as it was named until it is answered or emptied) and keeps what the form has no role
for, holds a digest of the stamp it was set over (so a new stamp is told from a table written since), writes nothing to
the source and gives way to the stamp when cleared. Each role takes the kinds of column its views were found to read,
told from the type alone in one place (`workbench.lancekit.column_kinds`): the form offers a role those, and a save
whose role names a column of another kind is refused, by role, column and what the role takes. **A description fits its
tables role by role** (`workbench.lancekit.descriptor.fit_descriptor`, the one place that decides it, for every service
and at every version read): the items' table and key, the document key and, where documents are declared, their table
and media are what every role rests on, and without one of them the description is not used, saying why; every other
role whose column or table is gone, renamed or of another kind is left out alone and said in words
(`DatasetDescriptor.left_out`, by the role's path in the form), a door that needs it answering those words
(`why_without`). A table a reader is given no word of is left out for them in silence (`registry.unknown_to`). The app
says it once in the status bar, with "Describe again" for who may, at the role in the Schema panel's description, and
on each panel or control that is disabled for it. An item is
named by its document's key and then the rest of its own (`Identity.item_fields`), each value as text at every door
(`workbench.lancekit.keys`), a unit key writing each percent-encoded. The viewer suggests it role by role from the tables (`GET /api/datasets/{id}/descriptor/suggestion`,
`workbench.lancekit.suggestion`), and the annotator keeps a person's answers (`GET`, `PUT`, `DELETE /descriptors/{dataset}`,
built by `workbench.lancekit.declaring`), set only by someone who may write every table it names (`docs/DEPLOY.md`
§ Who may describe a dataset), and every service applies it after the caller's own opens of each table it names
(a save seen at once by its saver through `?descriptor_revision=` and by everyone within
30 s). What a dataset somebody holds open says of itself fits its tables as they are read (`registry._Descriptions`,
`docs/design/data-path.md` §6): a version of other columns, another stated key or another stamp than the ones held has
the dataset opened again whole, once however many meet it, by the read that meets it: a Refresh (`?latest=true`) asks
every table, a read that names no version those it opens and, once a minute, those that carry a stamp (every one where
nothing describes the dataset). That read is made once more on the same request, by the roles and columns that stand
(`workbench.media.read_route`; the route class of every door that reads a dataset). A read at versions (`at=`) is
described as those versions are, and a check of the latest versions opens nothing: it marks the dataset, for the next
such read or the next minute's listing to open again.
A table Lance cannot read for what it is (`workbench.lancekit.unreadable`: a newer Lance wrote it, or its newest manifest
is damaged, told from a store that does not answer by the kind Lance's own error begins with) costs itself alone (as
does an older version whose file is damaged, which the table's history names and lists the others): the
dataset is held without it and names it with what may be asked for wherever it is met, its own doors answer 409, as do
those of a dataset whose description needs it, saying so (a store that refuses the key it is asked with is a 502 that says that), each minute's listing tries it again, and the versions before it are read as ever.
A dataset's knowledge graph is
its descriptor's `graph` (`workbench.lancekit.descriptor.GraphBinding`, the shape lance-csr's `GraphConfig` takes): its
node types (a label, a table, its key, and the columns that name, kind and rank a node; one that is a part of a document
says which columns hold the document, the words and the times, a passage) and its relationships (a type, a table, the two
node types it joins and the columns that name them), each table called what it is called. A table only the graph is read
from costs the graph alone (`Declared.tables_required` is what the rest needs): gone, refused a reader or one Lance cannot
read, the graph is not built and the panel names the table and why; one a lakehouse gives that reader no word of leaves a person's
description without its graph for them, and says nothing (`registry.unknown_to`); one made again since a person described
the dataset leaves the graph out for everyone, which the description says. A table that lacks a column, or an end whose
type is not its node type's key's, is refused by name at a save, and leaves the graph out of a description that stands. The published stamp's own form
(`capabilities.graph`, tables of one prefix) is read into it in one place, `workbench.lancekit.graph_contract`. A node's id is
`<label>:<key>`, and a key alone, as older links carry, names the node where one node type holds it. A dataset's schema (`GET /api/datasets/{id}/schema`, `viewer.services.schema`, the Schema panel's one read) is
each table's version, rows, fragments and deleted rows with the table's own compaction settings they are judged by, fields
with their Arrow types, key and indexes (none Lance keeps for itself, `__lance_*`) with the rows each
covers and does not, with the roles and connections of the descriptor that applies and who set it (else the
suggestion's, marked suggested, made with no sample), from the metadata the caller's open holds: it reads no row and asks
the catalog nothing past the dataset's open (`docs/design/data-path.md` §6). A person's own query of
a dataset, read-only SQL over its tables or Cypher over the graph its description states (`POST /api/datasets/{id}/query`, `language`, `viewer.services.queries`, the Query panel; ADR 0049 and 0050, `docs/design/data-path.md` §11), runs one statement in one
process of its own (`viewer.services.query_process`, started as `derive` starts a decode, `workbench.child_process`) on lance-csr's `SqlEngine` or `CypherEngine`: it is handed, over a pipe, the statement, the values of its `$names` (bound, never written into it) and the location,
version and vended credential of the tables it names or its graph is made of, each opened as the caller at the page's versions, and nothing else, so any other name is not found; it is killed at 336 MiB resident, 2 s past its 15 s
and when its caller leaves, which is what Cancel does; it answers at most 10,000 rows and 16 MiB, kept whole in the answer budget and paged from it, each page naming its answer's digest so a replica that made other
rows refuses the page (409); it takes a derived build slot; every refusal names its rule or bound (`reason`) and the place in the text where it is known; media columns are read by none; and the audit trail holds the statement's digest, never its text, and no log what a person typed or a cell holds. The nodes an answer in Cypher names are drawn (`POST .../query/graph`, `viewer.services.drawn_answer`): at most 500, found by their keys in the graph the pod keeps, with the relationships the answer names between them, each the way its row has it, or every one there where it names none. A dataset with none (or an invalid one) is shown from its
schema as a plain table (`viewer.services.plain_rows`, the dock's Rows and Row panels, `#lib/plain`): paging, sorting where
Lance orders a column, narrowing by typed filters (a column, an operator its type offers and a value, never SQL:
`workbench.lancekit.row_filters`, each column's `operators` in the answer; the chips and form of `#lib/explore/filters`,
`where=<column>.<operator>.<value>` in the address and in a saved view), text search only where a full-text index is (of texts or lists of them; a phrase only where it keeps positions), similar rows only where a vector index is (these, a dataset's search, its Similar and the grid's find-similar each answered or refused within the app's 20 s but for what a model it asks takes, at most 16 steps of them at once in a pod: `workbench.lancekit.timed_reads`), neither in a table with its own column under the name Lance gives what it ranks by (`_score`, `_distance`), a blob
cell's image or audio previewed through a signed media URL, every read bounded (a page's depth; a sort's keys, judged
before it runs, a column past 1 GiB on disk (the table's own statistics) or a page whose kept rows, estimated from a
256-row sample of the column's decoded width, pass 144 MiB refused with the bound named; a filter likewise, with a sort beside it, past 1 GiB of the columns it reads
on disk or 192 MiB of the largest fragment's values decoded, a column an index answers costing neither, its rows counted
only while that is under 128 MiB on disk and else said to be more, ended at 15 s and when nobody waits; a sort answers its caller by then too, and holds its slot until Lance answers; one sort or filter at a time or 503 and
Retry-After; a sort by cells past 64 KiB on average, by that sample, refused where the whole column decodes past 144 MiB; a cell's text and list cut at the read, a few rows' cells decoded at a time so that a
page holds under 150 MiB beside cells of 40 MiB scattered in it (`workbench.lancekit.cells`, the one reader of a few rows' cells, which every list of rows, hits, documents and labels uses, a page of long rows of a table of more than 256 files asking the store for its rows' own files alone, a text answered whole
at most 1,048,577 characters and 32 MiB an answer, said; what it does not bound is `docs/design/data-path.md` § A few rows' cells), the nested cells of an answer past 16 MiB left out and said, a plain binary cell never read); nothing is guessed and nothing is
built. Its Atlas, Graph
and Tree are the person's to set up (`viewer.services.derived_views`, `#lib/plain/SetupForm.svelte`): they pick the
columns (two numbers or a vector for the atlas, which the viewer projects by PCA on numpy's `eigh`; an edge table's from
and to, or an id and what it points to, for the graph; an id and a parent, or a path and its separator, for the tree),
the form opens on what the table's profile suggests and fills a role in only where exactly one candidate fits
(`#lib/plain/suggest.ts`), and nothing is drawn until they confirm; while they edit, the form asks only the
`graph/check` and `tree/check` doors, which read the profile's sample, once the columns have stood still. Each derived
read (`GET .../tables/{table}/profile`, `atlas`, `graph`, `tree`, their checks and node rows) is behind the same gate as
the rows, names columns only after checking them against the schema (a duplicate pick is refused), reads an evenly
spaced sample past its cap through Lance's `take` with every text cell cut in the projection, stops at its deadline and
at 96 MiB of values (`READ_BYTES`) and says so, builds a structure only from the rows its bound holds and says so too
(the read thinned evenly, every n-th row kept, the same rows for the structure and a node's rows, so a node's count is what its rows list: a graph's and a parent tree's at 32 MiB of
keys, `KEY_BYTES`; a path tree's at about 2,500,000 levels, `PATH_LEVELS`, and 32 MiB of distinct level names,
`PATH_TEXT_BYTES`; so every build fits the 352 MiB it reserves), leaves out and counts a non-finite weight, size or position, answers
its rows and its graph as Arrow and the rest as strict JSON (`docs/design/data-path.md` §5),
keys a graph node by its type (`i:1` and `s:1` are two nodes), splits a path to at most 16 levels, keeps
the heaviest edges and largest branches, is kept per (dataset, table, version, columns) within the pod's ONE answer budget
(`media.viewer.answerBytes`, `docs/design/data-path.md` §6), takes one of `media.viewer.derivedBuilds` build slots when
cold or is refused with 503 and Retry-After (`workbench.build_slots`), stops when
every caller has left, and writes nothing. A node picked in the graph or the tree lists in the Rows panel the rows its
count counted, from `graph/rows` or `tree/rows` by the node's key (a tree node: the rows at or below it; its
"(itself)" leaf: the rows at it alone). Set-ups apply only to a table with no descriptor: a stamped dataset's Atlas,
Graph and Tree are its descriptor's, and a link carrying a set-up to one says it was not used. It reaches a
lakehouse only through what Sjöbod publishes, the way any outside tool would:

- data through stock `lance_namespace` and pylance, on the credentials the catalog vends;
- every other call through the catalog's and lineage's doors (`docs/sjobod/*-openapi.json`);
- the lakehouse's events as `docs/sjobod/COMMIT-EVENTS.md` describes them.

**Its authentication and authorization are its own and have nothing to do with Sjöbod's.**
- **Sign-in** is any OIDC provider the cluster runs (owner, 2026-11-16: Dex included). Neither Sjöbod nor the workbench
  hosts identity. The workbench has its own public PKCE client and its own audience there. Token exchange and DPoP are
  used only where the provider offers them: the app binds its tokens to the tab with DPoP (RFC 9449) when the
  provider's discovery advertises `dpop_signing_alg_values_supported` (`frontend/app/src/lib/auth.svelte.ts`), and
  every service verifies the token, and its proof unless the deployment says the provider binds none
  (`WORKBENCH_DPOP_REQUIRED=false`; a token naming a key is never accepted without its proof), on every request
  (`workbench.governed.deps`, `workbench.governed.dpop`). A person is named exactly as Sjöbod names them, from issuer
  and subject (`<idp id>~<subject>`, Dex's connector map, several issuers, a client's token naming nobody:
  `workbench.governed.identity`), so a grant in the workbench's store and one in Sjöbod name the same person. How long a
  signing key is trusted is one rule in every service (`workbench.governed.oidc.OIDCVerifier`): one background
  refresher per process (started by the app's startup, stopped at shutdown, restarted by a request if it ever ended)
  reads each issuer's key set every 60 s and discovery every cache TTL, gives each attempt 5 s in all (each read is
  streamed raw with `Accept-Encoding: identity`, cut at 1 MiB, follows no redirect, and is cut at that deadline from
  outside by a watchdog that shuts its connection down, so its thread ends then when it was in the TLS handshake, the
  headers or the body; the connect is bounded per address the name resolves to, at most what was left of the
  deadline for each, and a name lookup by nothing here; an attempt past it is abandoned and the next
  starts on a new connection, at most 2 abandoned ones running per issuer), and tries a failed one again after 5 s; a
  request never reads and never waits, and judges its token on the set read last while that is younger than 300 s,
  else answers 503 at once with Retry-After. So a key the issuer drops (Dex on memory storage drops them all at a
  restart) is refused everywhere within about a minute, and none is trusted past 300 s from its read while the issuer
  is away. A key that was in a set the process read and is absent from the two successful reads after it (periodic or
  forced, `RETIRE_AFTER_READS`; one read is not enough, since replicas of an issuer can serve different sets) is
  retired: a token naming it is refused 401 at once, with no read, no wait and no pace spent. Each issuer's own; only
  keys the issuer published; never one the current set holds again; remembered 24 h and at most 32 per issuer
  (`RETIRED_KID_SECONDS`, `RETIRED_KIDS_PER_ISSUER`); an issuer that serves a set without a key it still signs with for
  two reads running has that key refused until a read holds it again. A key absent from one read so far, a forgotten
  one, or one a pod that started after the rotation never saw, meets the rule that follows. The one wait: a token
  naming a key the set does not hold and that is not retired asks for one forced read (at most one per issuer per
  30 s), and it and every such token arriving while that read is in flight, at most 8 per issuer (`FORCED_WAITERS`:
  a page's parallel reads after signing in again at a restarted issuer fit, a flood of forged `kid`s parks no more),
  wait for its outcome at most 5 s, and is let in when that read holds its key. Such a token is refused 401 ONLY when a
  read that STARTED after it asked found a set without its key (a read that began before it may predate the key);
  past the cap, with the pace spent, when the read failed, or when the read it joined began before it and lacks the
  key, it is a 503 with Retry-After (the
  sooner of the pace, the periodic read and the retry of a failed forced read, at most 30 s), so a forged `kid` ends
  nobody's session. The app sends a read that met such a 503 again after its Retry-After (`#lib/api/client.ts`, at
  most 3 times and 30 s in all; never a write), as it does a GET, or a POST that only reads (`repeatable`), whose
  connection was dropped or that a gateway answered in the service's place (a 502, 503 or 504 that is no JSON, since
  every service answers its failures as problem+json), after 0.5, 1.5 and 3.5 s; a service's own failure and a timeout
  stand at once. It answers any 401 that challenges the session (`WWW-Authenticate`:
  the door's own, and the delegation's "the session must be renewed") with ONE prompt to sign in again that comes back
  to the same address (`#lib/reauth.svelte.ts`, the shell's session prompt), the page behind it keeping what its reads
  had answered (`#lib/reads.svelte.ts`: a read the session was refused for leaves an answer it held), never a 403, a
  503 or a 401 a service only relays, and never sends the person away on its own. After a restart of the issuer, the
  first read a service refuses asks it once more (the second read without the key) and is refused; the page's reads
  that wait on that same read are refused when it ends, and every read after it at once.
- **A reload keeps the session through the issuer's own** (ADR 0020; `#lib/auth.svelte.ts`), where the deployment
  allows it (`/config.json`'s `silentSignIn`, the chart's `app.oidc.silentSignIn`, on by default; off for an issuer
  with no session of its own, such as the dev Dex v2.46.1 without `DEX_SESSIONS_ENABLED`, which shows its form for
  `prompt=none` and with its approval screen then refuses it; off changes only that, and the sign-out record and the
  back/forward cache reload below hold either way). Tokens stay in memory; the first sign-in a tab sends asks with
  `prompt=none` by a top-level redirect (no iframe: the issuer's cookie rides a top-level navigation under any
  third-party-cookie policy), so an issuer holding the person's login session signs them in again with no form, back at
  the same address (path, query and fragment, through the OIDC state). An issuer that answers an error is asked ONCE
  more, interactively, and never silently again until a sign-in completes (`workbench.silent-sign-in-tried` in
  sessionStorage); a page restored from the back/forward cache while its sign-in was in flight loads again. Sign-out
  ends the issuer's session at its `end_session_endpoint` (with `id_token_hint`, back to `<origin>/`, which the client
  must register as a post-logout redirect), and writes a new random id to `workbench.signed-out` in localStorage,
  which is never removed; a completed sign-in writes the id it answered to `workbench.signed-in-after`. While the two
  differ the person is signed out: no sign-in is silent and each sends `prompt=login`. Another tab still signed in drops
  its tokens when it sees a new sign-out id and raises the shell's one prompt (nothing navigates until the person
  chooses "Sign in again", which keeps the canvas's unsaved edits), and a sign-in sent before the last sign-out is
  discarded at its callback, whatever happened in between. None of these values is a credential.
- **Authorization** is the workbench's own OpenFGA model and store (`workbench/governed/auth/model.fga`): an org's
  admins and members, a project's five roles (owner > manager > reviewer > annotator > viewer), and the tasks and corpora
  that inherit from a project. It never asks Sjöbod's decision door or Sjöbod's OpenFGA store, and Sjöbod knows
  nothing of the workbench's users or roles. The model and the declared organisations are written by the model writer
  (`python -m workbench.governed.auth.write_model`), a Job the deployment runs; a service finds the store by its name
  and the model its own image carries, and never writes either.
- **Data** in a Sjöbod lakehouse is Sjöbod's to govern. A read is made as the person: where the provider exchanges its own
  tokens (RFC 8693, Keycloak), on a token the service exchanges for them (`workbench.governed.token_exchange`,
  `WORKBENCH_LAKEHOUSE_DELEGATION=exchange`); where it does not (Dex), the app's sign-in asks for the lakehouse's
  audience too, and the service passes the person's own token on unchanged, only when it names that audience and no key
  (`forward`). Delegation is per issuer, and a token is never sent to an issuer other than its own. What a service does
  as itself (a publish, a signed media link's cell, a lakehouse source read as the workbench, the demo loader) it does
  on its pod's projected ServiceAccount token for the lakehouse's audience (`WORKBENCH_LAKEHOUSE_TOKEN_FILE`,
  `token_exchange.ServiceToken`, read at every call), which the lakehouse names
  `kubernetes~system:serviceaccount:<ns>:<sa>`; the workbench holds no client secret for itself. A publish is written
  as the annotator's pod after the workbench's own `can_publish` check on the project, into the
  warehouse the deployment publishes to (`ANNOTATOR_PUBLISH_WAREHOUSE`, `annotations`; ADR 0038), in the project
  organisation's namespace of it, where the lakehouse grants that ServiceAccount `writer` and nowhere else, a new table each time,
  in batches planned once and each sent under its own `Idempotency-Key`, resumed from the annotator's Postgres after a
  cut (a publish that cannot be resumed is abandoned, `abandon_publish`, its partial table named on the project), and names the person in the commit; the lakehouse's provenance of
  each version it wrote is read back and kept on the project, and the columns are `docs/PUBLISHED-LABELS.md`. A corpus
  binding grants reading, never writing. Sjöbod decides whether that caller may, and its refusal is final.

The settings, one `WORKBENCH_*` name each (`workbench.governed.settings`); every credential is a mounted file:

| Setting | What it names |
| --- | --- |
| `WORKBENCH_OIDC_ENABLED`, `_ISSUER`, `_AUDIENCE`, `_IDP_ID`, `_DISCOVERY_URL` | sign-in, on by default; the provider, the workbench's own audience, and the idp id its people are principals of (`<idp-id>~<subject>`) |
| `WORKBENCH_OIDC_SUBJECT_CLAIMS`, `_CONNECTORS`, `_CLIENT_MARKER`, `_PROVIDERS` | how people are named, as Sjöbod names them (Sjöbod's ADR 0208): the subject claims, a Dex connector map (`{"local": "dex"}`), the issuer's client marker, and further issuers |
| `WORKBENCH_DPOP_REQUIRED` | whether every token must come with a DPoP proof: on by default; off only for a provider that binds no token, and then a bearer is accepted only when it names no key |
| `WORKBENCH_INSECURE_ALLOW_UNAUTHENTICATED` | the only way to run with sign-in off, refused unless sign-in is off; a service with it logs a warning at start |
| `WORKBENCH_PUBLIC_URL`, `WORKBENCH_PUBLIC_MOUNT`, `WORKBENCH_DPOP_WINDOW_SECONDS` | the URL a DPoP proof's `htu` names (and the path a gateway rewrites it to), and the proof's `iat` and replay window |
| `WORKBENCH_OIDC_CLIENT_ID`, `WORKBENCH_OIDC_CLIENT_SECRET_FILE`, `WORKBENCH_LAKEHOUSE_AUDIENCE` | the lakehouse's audience for a person's token, and the workbench's confidential client at the primary issuer, which exchanges a person's token for it and does nothing else (refused beside `forward`); its secret is the issuer's to rotate (`docs/DEPLOY.md` § Credentials) |
| `WORKBENCH_LAKEHOUSE_TOKEN_FILE` | a credential: the pod's projected ServiceAccount token for the audience the lakehouse verifies pods for (Sjöbod's `sjobod-catalog`), read at every call, which every read and write a service makes as itself presents; unset, a service that reads a lakehouse as itself answers 503 |
| `WORKBENCH_LAKEHOUSE_DELEGATION` | `exchange` (default) or `forward`: how the primary issuer's people's reads reach the lakehouse; `forward` needs `WORKBENCH_DPOP_REQUIRED=false`. A further issuer names its own in its `WORKBENCH_OIDC_PROVIDERS` entry (`lakehouse`, with its own client), or its people's reads are refused: a token is exchanged only at the issuer that signed it. Under `forward` a read presents the person's latest token, never one past its own `exp` (`token_exchange.PersonTokens`) |
| `WORKBENCH_SOURCES_FILE` | the sources declaration (`{"sources": [...]}`, `workbench.sources`), a file the chart renders from `sources` (`<release>-sources`); a relative local path in it is read beside the file. `WORKBENCH_SOURCES` gives the list inline (tests). No source names a credential: a property or storage option off the allow-list (`workbench.source_keys`) is refused at load, by name |
| `WORKBENCH_DEFAULT_DATASET`, `WORKBENCH_DESCRIPTOR_DIR` | the dataset a request naming none reads (`<source>~<namespace>`; the annotator's must be annotatable), and where a dataset's descriptor may be given as a file |
| `WORKBENCH_DESCRIPTORS_HOST`, `_PORT`, `_DATABASE`, `_LOGINS`, `_ROLE`, `_USER`, `_SSLMODE`, `_CA_FILE` | the viewer's and search's read of the descriptors people set, in the annotator's PostgreSQL, as a base role that may select that table alone (`_ROLE`, `workbench.descriptors`): each new connection logs in on a login the secret store issues at `_LOGINS` (its database engine's `creds/<role>`), or, on the loopback with no store, as the role `_USER` the database trusts there; exactly one of the two. The release's migration Job grants it to `ANNOTATOR_STATE_DESCRIPTOR_READER`, and the annotator reads them on its own state login |
| `WORKBENCH_PROOFS_HOST`, `_PORT`, `_DATABASE`, `_LOGINS`, `_ROLE`, `_USER`, `_SSLMODE`, `_CA_FILE` | where every service records the DPoP proofs it accepts (`dpop_proofs` in the annotator's PostgreSQL, as its own recorder role that may insert and sweep them alone), so a proof is accepted once across every replica; unset, a process keeps them in its own memory (the chart sets them whenever auth is on) |
| `WORKBENCH_SECRET_STORE_ADDR`, `_ROLE`, `_AUTH_MOUNT`, `_TOKEN_FILE`, `_CA_FILE` | the platform's secret store (OpenBao) a pod logs in to as itself (`workbench.governed.secret_store`): at its Kubernetes auth method (`_AUTH_MOUNT`, `kubernetes`) as the role bound to its ServiceAccount, on its projected token for the store's audience (a credential, read at each login); the store token it gets is held in memory and made again at half its lease. Under it the store issues the pod's database logins and signs its media links; unset, the pod asks no store for anything |
| `WORKBENCH_CORS_ORIGINS`, `WORKBENCH_DOCS`, `WORKBENCH_MAX_BODY_BYTES`, `WORKBENCH_AUDIT_ENABLED` | what the app factory (`workbench.app.make_service_app`) builds every service with: the origins besides the app's own a browser may call from (none by default), the interactive docs (off), the request-body cap (64 MiB; the viewer and search 32, the annotator 16), the audit trail (on) |
| `WORKBENCH_OTEL_ENABLED`, `WORKBENCH_OTEL_TOKEN_FILE` | whether a service exports its traces, metrics and logs (the audit trail on its own scope, `workbench.audit`, which the platform's gateway may route to a table of its own) over OTLP/HTTP to the `OTEL_EXPORTER_OTLP_*` endpoint, as its own `service.name`; and the mounted projected token each export presents, read when it is sent (`workbench.otel`). `service.version` is the tag of the image the pod runs (`workbench.otelEnv` in the chart). What the workbench traces and counts by its own hand is `workbench.signals`: a client span needs a request or a run it is part of; a poll (the issuer's keys, a model server's health, a database login, the authorization store's start and each ask of it, the sweep for publishes and exports) makes no span and is counted in `workbench.polls`; a publish a sweep takes up is a trace of its own, and a publish or an export a request runs is a step of that request; a statement is a span, and a wait of a millisecond or more for its pooled connection another (`workbench.governed.pooled`, which names a statement by its operation and table and never holds its text); each table open and read is one, made where `X-Read-Summary` learns of it (`workbench.lancekit.read_summary`). A refusal for load carries its bound (`DomainError.bound`) and is counted once, where it is answered. Every metric label is a member of a closed set, each series starting at 0. No span or label holds a person, a value, a statement, a search, a key, a path or a location, nor an error's words; an exported log record holds its message with the values left out, the error's class and frames, and the fields `workbench.otel` names, the whole record standing in the pod's own log under the same trace (`docs/DEPLOY.md` § Logs) |
| `ANNOTATOR_MODEL_ENDPOINT_URL`, `_TOKEN_FILE`, `_TIMEOUT_SECONDS` | the model endpoint assist asks by the workbench's model protocol (`docs/model-protocol.md`, ADR 0023, 0030 and 0032: a Ray Serve deployment; the chart's `models.endpoint`), the mounted file holding the token the annotator presents to it as itself (a credential: a projected ServiceAccount token for the endpoint's audience, read on every call, required with a URL), and how long an ask may take (default 30 s); no URL, no assist, said to the person |
| `WORKBENCH_EMBED_URL`, `WORKBENCH_RERANK_URL`, `WORKBENCH_MODELS_DEADLINE_SECONDS` | the embedding and reranking model servers search queries and the viewer's health reports on (the chart's `media.models`, required while search is enabled), and how long one search may wait on them in all (`media.search.modelsDeadlineSeconds`) |
| `WORKBENCH_ANSWER_BYTES` | the one byte budget every answer a viewer or search pod keeps shares, keyed by its tables' versions and by the code that made it (`answers.revision`, a digest of the image's own files, so a browser is never told that an answer of an earlier release still stands) (the chart's `media.<service>.answerBytes`; 0 keeps none, and a viewer keeping none refuses the knowledge graph, naming why); one kept answer takes at most half of it (one larger is served and not kept), and the knowledge graph's tables are read to that half, never past 96 MiB (a read holds its bound), so it is kept: it is counted as what it holds, each column copied into a buffer of its own as it is read (`answers.compacted`; measured from 1 KiB to 96 MiB; `docs/design/data-path.md` §6) |
| `WORKBENCH_MEMORY_LIMIT_BYTES` | the pod's memory limit, rendered by the chart from the container's own `resources.limits.memory` (downward API): its one memory budget (`workbench.media.memory`) reserves the baseline, the answers, the datasets held open for people (256 MiB, each weighed by its tables and columns, the longest unread let go first), the viewer's derived builds, reads of `derive`'s answers, sort slot and opens and cells kept for signed links, the one picture (480 MiB, `search.core.config.PICTURE_BYTES`) and the one filtered search (256 MiB) search reads at a time and the annotator's publish and export runs (192 MiB each: 176 of its items and batch, `RUN_BYTES`, and its own session's 16), and divides the rest, at 7/4 bytes resident a byte of cache weight (`RESIDENT_PER_WEIGHT`), evenly among its sources: one Lance session a source, shared by everyone who reads it (ADR 0051). Settings that leave a source under 32 MiB refuse to start naming the bound. The chart's viewer and annotator are 2048Mi, search 3Gi (each also what the service assumes where nothing renders one, the local stack): with two sources a source gets 174, 256 and 484 MiB |
| `VIEWER_DERIVE_URL`, `VIEWER_DERIVE_TOKEN_FILE` | where the viewer asks `derive` for a document's waveform and spectrogram, and the pod's projected token for `derive`'s audience it asks with (`viewer.services.waveform`, ADR 0043); a `derive_url` needs `VIEWER_MEDIA_LINK_TRANSIT`, and with none set the waveform and spectrogram doors answer 503 |
| `DERIVE_MEDIA_URL`, `DERIVE_CALLER_ISSUER`, `DERIVE_CALLER_KEYS_URL`, `DERIVE_CALLER_KEYS_ALLOW_HTTP`, `DERIVE_AUDIENCE`, `DERIVE_CALLERS` | `derive`'s: the viewer's signed media door it reads a cell through, and who may ask it, a token of the cluster's issuer for its audience naming a subject of `DERIVE_CALLERS`, verified against the key set read from `DERIVE_CALLER_KEYS_URL` (the issuer itself when unset; the development issuer mirror over HTTP) (`derive.callers`) |
| `DERIVE_DECODES`, `DERIVE_DECODE_MEMORY_BYTES` | `derive`'s decodes at once (2; one past it answers 503 with Retry-After), and the address space each decode's process may map (512 MiB); it refuses to start unless 160 MiB and those fit `WORKBENCH_MEMORY_LIMIT_BYTES` |
| `VIEWER_DERIVED_BUILDS` | how many derived builds the viewer runs at once (a view set up on a plain table, a knowledge graph built cold, and a person's own query, whose process and answer divide it), each reserving 352 MiB of the pod's memory budget |
| `ANNOTATOR_STATE_HOST`, `_PORT`, `_DATABASE`, `_LOGINS`, `_ROLE`, `_USER`, `_SSLMODE`, `_CA_FILE` | the annotator's own PostgreSQL (its projects, tasks, drafts and claims, and the saved views people share): names only. Each new connection logs in on a login the secret store issues at `_LOGINS`, a role of its own the store drops when its lease ends, and acts as the base role `_ROLE`; or, on the loopback with no store (the local stack, the suite), as `_USER`. A login is used for new connections while it outlives a pooled connection's 10 minutes, then the next is read; one the database refuses is dropped at once. `verify-full` against the CA by default, `disable` refused off the loopback; unset, the project and task plane answers 503 |
| `ANNOTATOR_MIGRATE_REQUEST_ROLE`, `_LOCK_TIMEOUT_SECONDS` | the migration Job's own (`annotator.core.config.MigrateSettings`, beside the `ANNOTATOR_STATE_*` names, whose `_LOGINS` and `_ROLE` there name the migrator's logins and base role): the request role the pods act as, which it takes ownership from and grants reads and writes of the rows, and how long each of its changes waits for a request's lock (10 s) before the run fails and the Job runs it again (the chart's `state.role`, `state.migrate`) |
| `ANNOTATOR_STATE_STATEMENT_TIMEOUT_SECONDS`, `_LOCK_TIMEOUT_SECONDS` | how long one statement may run, waiting included (default 30 s), and wait for another request's lock (10 s), before the database cancels it; the request answers 503 `statement-cancelled` with the reason, its transaction rolled back (a request that gets no connection of the pool in time answers 503 `database-busy`) (the chart's `state.statementTimeoutSeconds`, `lockTimeoutSeconds`) |
| `ANNOTATOR_LIVE_STREAMS`, `_STREAMS_PER_PERSON`, `_STREAM_SECONDS`, `_HEARTBEAT_SECONDS`, `_BACKLOG`, `_SEND_SECONDS` | the bounds of the live streams one replica holds (ADR 0040; the chart's `live`): how many in all (default 500, 503 past it) and of one person (8, 429), how long one lasts before the app opens the next (300 s, or the token's expiry if sooner), how often a quiet one says it is open (15 s), and when a browser that stopped reading is dropped (256 changes waiting, or no frame taken for 10 s) |
| `ANNOTATOR_PUBLISH_WAREHOUSE`, `_BATCH_BYTES`, `ANNOTATOR_LAKEHOUSE_KEY_LIFETIME_SECONDS` | the warehouse every publish lands in (`annotations`; each organisation's namespace of it, `annotations$<org>`), the most Arrow body bytes one of its writes carries (16 MiB, and no more, which is what a run's memory is set aside for; planned once per publish), and how long the lakehouse keeps a write's `Idempotency-Key` (86,400 s), past which an unanswered batch is judged by reading the table |
| `ANNOTATOR_RUN_LEASE_SECONDS`, `_REDRIVE_SECONDS`, `_CONCURRENCY` | the one runner of publishes and exports (the chart's `runs`): a run's lease on its record (default 300 s, renewed every third), how often each replica sweeps for runs no live replica holds (30 s, jittered), and how many of either kind one replica drives at once (2, below the pool size), 192 MiB of its memory budget reserved for each |
| `ANNOTATOR_EXPORT_STORE_URL`, `_STS_URL`, `_REGION`, `_TOKEN_FILE`, `_ROLE_ARN`, `_SESSION_SECONDS` | the platform's object store exports write to (ADR 0039; the chart's `exports.store`, off until Sjöbod #888 is live), path-style; its STS when another (AWS); the region (`us-east-1`); the mounted file holding the annotator's projected ServiceAccount token for the store's audience (`sjobod-object-store`), a credential, exchanged at each session by AssumeRoleWithWebIdentity and required with a URL; the role an exchange names where the store asks for one; and a session's length (900 s, renewed at half); no URL, an export says no S3 store is configured |
| `ANNOTATOR_EXPORT_GRANTS` | the `s3://<bucket>[/<prefix>]` locations the platform granted the workbench (a JSON list; the chart's `exports.grants`, matching `deploy/lakehouse-client.yaml`'s `objectStore`), outside which a target is refused before anything is written |
| `WORKBENCH_FGA_ENABLED`, `_API_URL`, `_STORE`, `_MODEL_ID`, `_CREDENTIAL_FILE` | the workbench's own OpenFGA store, found by name, its model by the body the image carries unless pinned; required with sign-in on beside a source the workbench authorizes, and the chart gives it to the viewer and search there as to the annotator; the credential is the pod's projected ServiceAccount token for the store's audience (`workbench-openfga`), read at every request, which the store verifies by OIDC against the cluster's issuer and its allow-list of the release's accounts |
| `VIEWER_MEDIA_LINK_TRANSIT`, `VIEWER_MEDIA_LINK_KEY` | the secret store's transit mount and the key in it (`media-links`, ed25519) the viewer's media links are signed with (`viewer.services.signed_media.MediaLinks`), the private key never leaving the store: a link names the key version that signed it, and every fetch is verified in the viewer against the key's public versions, read from the store every 30 s and on an unknown version, so it verifies until the store's operator retires that version and is refused within 30 s of it; unset, the signing door answers 503 |
| `VIEWER_MEDIA_URL_TTL_SECONDS` | how long a signed media URL serves its cell: default 300, from 10 to 3600 |

It imports no Sjöbod code and shares none with it. What it once imported from Sjöbod is its own copy here, under its own
names, changed freely: the `workbench` library, and the frontend package `@workbench/config`. Its
licence is Apache-2.0 (`LICENSE`, ADR 0024). Its design system is `@ui-kit/core`, which lives in a repository of its own (the design system's repository). Its settings are `WORKBENCH_*` environment variables
(the `LANCE_*` ones name what it asks of a lakehouse). Sjöbod lives in Sjöbod's repository, which each checkout names for itself (`SJOBOD_CONTRACT_SOURCE`, below);
compute (Ray Serve) is a repository of its own, called over HTTP, and a model is an endpoint the workbench is given and never deploys (ADR 0023).

The code came out of Sjöbod's history at `64ef118a9` on 2026-11-14 (issue #1).

## Where the work stands

Work is tracked one GitHub issue per row, in the order of the pinned map issue (#33, § Agent skills): the rows of the
spec #16, whose comments also hold the questions still open for the owner. The closed issues #1 and #6 to #10 (WB-A to
WB-E) record what landed before it, #9's above all, and the decisions already made are `docs/adr/`. The owner's order
(2026-11-16) was to make it run before any feature step: `make local` runs the whole app on demo data with sign-in off (R1), and the annotator
keeps its state in its own Postgres (R2). R3 made sign-in work with whatever OIDC provider the cluster runs (token
exchange and DPoP only where the provider's discovery offers them) and built the first cluster run (`make deploy-dev`,
docs/DEPLOY.md). R4 made the workbench read any Lance source (`workbench.sources`, above); R5 made a dataset one dock whose panels are
every view (graph and tree beside the atlas, one navigation, the view in the address); R6 the set-ups of any table;
D3b-2a the labeling canvas's classes, names and review panel, and audio and video labeling on the shared viewers;
D3b-2b text spans, compare and assist; then work in progress moved into the annotator's Postgres (Lance written only
at publish); D3c-a the project's screens (data manager, browse, review, settings, people by name); D3c-b the bulk-labeling grid. D3c-c live updates of a project's screens and the canvas (ADR 0040, WB-109), with which the old annotator app (`frontend/annotator`) and the two packages only it used were deleted (ADR 0021). Batch derivers are not part of the workbench (ADR 0041). Of the old annotator app, the app holds its text viewer and
span surface (`TextViewer`, `TextSpanSurface`, `DocumentTextLane`, `span-render`, `span-remap`, `text-lane`, in
`#lib/canvas/text` and `#lib/canvas/span-remap.ts`), its interactive assist (`AiAssistBar`, the click session,
`assist.remote`, as `#lib/canvas/AssistPanel.svelte` and `#lib/api/assist.api.ts`) and a version compare in place of its
`compare.ts`/`CompareView` (`#lib/canvas/compare`); `AdjudicationPanel` was already in. Not ported, by decision: the
multi-key pairwise preference view (`CompareView` over `?keys=`; a task opens its first unit), the few-shot propagate
panel and its jobs door (`PropagatePanel`, `propagate`: batch derivers are not part of the workbench), and the zone-wide `/assist`
registry page (the canvas's panel lists the models). Its bulk grid is `LabelGrid.svelte`; not ported from it, by decision: its
model-filled recipe columns (a batch deriver, not part of the workbench). The grid's find-similar (F) lists the project's items nearest the
one in focus, from that item's own stored vector in its table's search vector binding, else `sampling.embeddings`
(`annotator.similar`, `GET /projects/{id}/tasks/{task}/similar`: the 200 nearest rows asked of Lance through the one
nearest-neighbour query search and the viewer's neighbours also ask, `workbench.lancekit.nearest`, narrowed in Postgres to the project's items the
listing's filters keep); its in-cell text edit (F2, `#lib/projects/grid-text.ts`) is the canvas's own text through the
canvas's save door, on the revision the field was read at, undone by the grid's undo. The release
runs on the development cluster (`make deploy-dev`, docs/DEPLOY.md), and each landed step's comment on #9 names the
revision it was read back on. Two live copies of one session must never drive the same worktree: before resuming an agent
after a restart, check `~/.claude/sessions/*.json` for a second process with the same session id.
Assign yourself the row you take (`gh issue edit <n> --add-assignee @me`).

## Engineering principles (read first)

**State-of-the-art work. Do things properly: no shortcuts, no band-aids.**

- **Fix root causes, not symptoms.** Never paper over an app or library bug at an outer layer (proxy, ingress, env hack,
  wrapper). A workaround is at most a clearly labelled temporary step, replaced by the real fix.
- **Verify like it ships.** A 200 from server rendering is not "working": exercise the real user path (a browser for UI,
  the actual client for APIs) and observe it end to end.
- **Plan before editing, and test first.** A non-trivial change gets a plan you can state, a RED test that proves the
  defect, then the fix.
- **Tests: invoke the testing skills first, every time.** Before writing, changing or deleting a test, invoke
  `testing-python` and read `writing-python`'s `references/testing.md` (and `fastapi`'s testing reference for a FastAPI
  door). Integration tests through real collaborators (the app over HTTP, real pylance, moto, a real OpenFGA) are the
  keepers; a unit test earns its place only for a pure function's distinct branches. No test reads source text, an
  AST, prose or file names: a code-shape rule belongs in ruff or nowhere. State the net test delta in each commit
  (§ Git). No test waits a fixed time: it waits for a condition (a locator, a surface's readiness attribute or test
  hook, `expect.poll` on the real state, an event) or moves an injected clock (`page.clock`, a `clock=` the code takes);
  oxlint refuses `waitForTimeout` in `e2e/`, and a wait that is itself what a test proves (nothing happens within a
  stretch) carries an inline disable giving that reason.
- **An agent's turn ends with a fast check** (`scripts/agent_check.sh`, the Stop hook in `.claude/settings.json`): on
  the files the working tree changed against HEAD and the untracked ones git does not ignore, ruff, ruff format, ty,
  oxlint, rsvelte-fmt, `vitest related` and the changed pytest files with the test files importing a changed module
  (at most 12), under one lock per host and within 120 s, naming what the cap left unchecked; never Playwright or
  Dagger. A failure is shown to the agent to fix (exit 2); the same failure shown twice lets it stop.
- **No silent scope-cuts.** Say what you bounded, sampled or deferred.
- **No backward compatibility before production.** No shims, dual paths or deprecation windows: change the thing and
  move every consumer in the same commit.
- **Lance-idiomatic, answered from Sjöbod's `lance_docs/` or a measurement on the installed pylance, never from memory.**
- **Four facts judge every design, GitOps first: GitOps, cloud native, Lance-namespace/table-idiomatic, zero trust.**
  GitOps: the release is what git declares, reconciled with no imperative step. Cloud native: platform services are
  named, never bundled; every component is a declarative Kubernetes workload. Lance-idiomatic: data through
  lance-namespace's doors and Lance's own primitives. Zero trust: no identity trusted by position, no secret through
  env, every credential scoped and short-lived. Name the fact each option meets or breaks before offering it.
- **Python follows the ra-skills `writing-python` and `fastapi` references, read before writing:** Pydantic-only
  structured models, `TypeError` for a wrong type, no `# type: ignore` / `# ty: ignore` (narrow or cast).
- **Owner decisions go through the multi-question tool**, each option with a concrete what, how and why. Research
  before asking: what the code, a measurement or the docs can answer is decided, with the evidence reported.
- **Stopping rules.** When a step needs no owner input, keep going; put status in the same message as the next action.
  Stop and ask only when you cannot continue without the owner, or before anything destructive or outward-facing.
- **The workbench is a web app for computer screens** (owner): no phone or tablet layout is designed, built, tested or shown in a picture,
  whatever a skill says of mobile first. A panel still fits any width the dock gives it.
- **The repository is org-neutral.** No file names the organisation or the institution it was made at, nor links to
  them, in its contents or its path: `scripts/forbidden_names.py` (run by `make lint`, so `make check`, by `dagger call
  lint` and by the pre-commit hook) fails on the name in every tracked file and every untracked one `.gitignore` keeps,
  outside `scripts/forbidden-names.allow`, whose entries each name a file, the text it may hold and why (the design
  system's git pin in `frontend/app/package.json` and its forms in `bun.lock`, and the shared Dagger engine's name here);
  any other match in that file fails. It fails on the lakehouse's old name too: it is Sjöbod in a sentence and `sjobod`
  where a machine reads it. Say "this
  repository", "the design system's repository", "Sjöbod's repository", `#n` for an issue, and `gh api
  repos/{owner}/{repo}/...` (gh fills both from the checkout); never a `--repo` flag. A host's or a CI run's address
  for another repository is its own setting, never git's (`SJOBOD_CONTRACT_SOURCE`).
- **Comments carry rationale and provenance, never history.** "This used to say X" belongs in the commit message.
- **Every canvas draws with WebGPU only** (#10, ADR 0046): hand-written WebGPU on TypeGPU over `@workbench/gpu` (`frontend/packages/gpu`; `typegpu`, pinned exactly; uniform structs, vertex layouts, buffers
  and pipelines are its typed schemas; `frontend/packages/gpu/src/core/host.ts` switches its JIT off with
  `setGlobalJITPreference('disabled')`, without which it probes `new Function` and the strict CSP reports it), and the
  plain "WebGPU is required" state where it is missing. An oxlint rule (`no-restricted-imports`,
  `frontend/.oxlintrc.json`) keeps every `typegpu` import under `frontend/packages/gpu/src/core`. Every shader is a `.wgsl` file beside its
  renderer, in one registry (`frontend/packages/gpu/src/core/shaders.ts`; each package that draws puts its own in, `shaderSet`) that each pipeline takes its body from,
  and each renderer declares its pipelines in a `*.pipeline.ts` beside it (`program`), reading what it draws with through a
  bind group layout (`bound`), so the pipelines are built once per device and kept with it (`frontend/packages/gpu/src/core/pipelines.ts`)
  and each canvas fills the layout with its own bind group; the browser suite's shader test asks the app to build every
  one and answer for every shader in the registry (`frontend/packages/gpu/src/core/programs.ts`, through the suite's hooks,
  `frontend/packages/gpu/src/core/test-hooks.ts`, which only a `vite build --mode e2e` or `vite dev` carries), and fails on an error, a
  warning or a shader compiled into no module. The atlas, the graph, the time strip and the image stage are
  surfaces on the app's ONE device (`frontend/packages/gpu/src/core`: `host.ts` makes it when the first canvas opens and keeps it for the tab, on a loss sets every
  surface up again on a new one, and when none comes, or one fails to start, each canvas offers Try again, which sets every waiting surface up on
  the one that comes; `surface.ts` is a canvas on it with its own size, view and frame scheduler, which follows its own
  window's device pixel ratio, holds exactly the screen's pixels that window lays it out on, and takes its frames from that
  window, so a popped-out panel's canvas draws at its window's scale and when that window renders). The browser suite draws
  with the deterministic-coverage switch on (`e2e/session.ts`), which every surface's view carries.
- **A row lands as one reviewed commit on `main`** (coherent rows together; `docs/agents/issue-tracker.md`). Two
  reviewers read it in parallel, each reporting by `docs/agents/review.md`, one for standards and security and one for the spec and usability (a browser walk
  with `playwright-cli` for UI), and every finding in the row's own code is fixed, LOWs included. Then the gates
  (`dagger call frontend-check`, `make dagger-e2e` at 0 failed, which a flaky test fails, the full `make test`), one
  commit with the tests delta and `Refs #n`, a push, a deploy to the dev cluster, a live read-back, and the row closed
  by hand naming the helm revision.

## Toolchain rules

- **NEVER DOCKER. Dagger builds every image and runs every gate.** No `docker build`, `docker run`, `docker compose`,
  `docker ps` or any other docker command, for any purpose. `dagger call image --name=<stem>` builds
  `.docker/<stem>.dockerfile`; an ad-hoc container is `dagger core container from --address=<img> ...`.
  - **One line decides Dagger's version**, `engineVersion` in `dagger.json`: every make target and CI run the CLI
    `scripts/dagger.sh` fetches at it, held to the digests committed there. A `dagger` command typed outside make is
    `bash scripts/dagger.sh <command>`, never the one on the PATH.
  - **On a host that runs a named engine** (the owner's runs `sjobod-dagger-engine`, which Sjöbod's repository starts
    at the same version), a Dagger CLI that names no engine starts its own and removes every engine named
    `dagger-engine-*`. The host names its engine once, outside git, in `~/.config/workbench/local.mk` (the Makefile's
    `HOST_SETTINGS`: `export DAGGER_ENGINE := container+docker://<engine>`), which every checkout and worktree reads, so
    every make target reaches it. Outside make the variable is set in the shell. CI has no named engine and no such file.
  - **`dagger call app-end-to-end` uploads the working tree, not the index**, and two Playwright runs at once void
    each other: on a host, run the suite only through `make app-e2e` or `make dagger-e2e` (§ Common commands), which
    wait for the host's one lock (`flock /tmp/workbench-playwright.lock`), and never while a test's red check has the
    code broken.
- **`mise.toml` names the version of each command-line tool** (uv, bun, helm, kubectl, prek), and `mise.lock` the digest of
  each download, for three platforms. Every make target puts those first on its PATH and installs a missing one; a version
  the lock lacks stops it. Outside make, `mise exec -- <command>` runs one (`mise trust` once a checkout). To move one:
  edit `mise.toml`, `mise lock`, and for bun `packageManager` and the images too. mise holds no task and no environment
  variable here: tasks are the Makefile's, settings mounted files and the chart's.
- **JS/TS uses bun exclusively** (`bun`, `bunx`; no npm, npx or pnpm). Every call is scoped to the frontend root:
  `bun --cwd=frontend run <task>` (the `--cwd=` form; with a space it silently does nothing).
- **JS/TS lint and format are oxlint and oxfmt** (`frontend/.oxlintrc.json`, `frontend/.oxfmtrc.json`); tabs, single
  quotes, print width 100.
- **Python uses uv (3.13), Ruff and ty.** `uv run <cmd>`; type-check with `uv run ty check` (the locked ty). Ruff line
  length is 160; `ty` fails on a warning.

## Common commands

| Goal | Command |
| --- | --- |
| First-time setup | mise on the PATH, then `make install` (the tools of `mise.toml`, uv sync, bun install, prek hooks, Claude Code plugins; the `ra-skills` marketplace their `@ra-skills` plugins come from is named in each person's own `~/.claude/settings.json`, not here, and `scripts/claude_bootstrap.py` stops naming it when the host lacks it) |
| Run it locally with real data | `make local`: installs, seeds three demo sources under `LOCAL_CATALOG` (`scripts/seed_demo_corpus.py`, declared by `scripts/local-sources.json`): a stamped page corpus (with an atlas, a topic tree and a synthetic knowledge graph of 3,000 entities), an audio dataset and a video dataset (two short WebM films with sound, encoded by PyAV) in a directory catalog standing in for a lakehouse (`lake`), an unstamped table two namespaces deep in a lance-namespace directory catalog (`archive`) and a bare `.lance` table with an image blob (`scans`), each with columns a person can set an atlas, a graph and a tree up on, builds the app, and runs the viewer, search and annotator with sign-in off behind the app's Gateway stand-in (`scripts/local-stack.sh`; `frontend/app/edge.ts` keeps a connection open as long as a service takes to answer, where Bun's own 10 s idle cut ended a cold waveform of a long film), on the loopback, printing the URL to open (http://127.0.0.1:8700/datasets; a port already in use is refused); the annotator's state runs on the pinned PostgreSQL (`make postgres`) on :8705, its data kept beside the catalog (`<catalog>-state`), and the anonymous person administers the organisation `local`, so projects can be created and labelled; the viewer signs its media links in the pinned OpenBao (`make openbao`) on :8707. Ctrl-C stops it; GNU make itself then prints `*** Interrupt`, which `bash scripts/local-stack.sh` run on its own (after `make local` once) does not |
| Stop the local stack | `make local-stop`: stops the stack recorded for `EDGE_PORT` (8700; `$TMPDIR/workbench-local-stack-<EDGE_PORT>.pid`) and no other process, and waits until its ports are free; `make local` checks the ports before it installs or builds anything |
| Deploy to the development cluster | `make deploy-dev` (images by commit, the PostgreSQL and OpenFGA fixtures, the model stand-in, the release, a read-back), each step its own `make dev-*`; `make undeploy-dev` removes what it installed (docs/DEPLOY.md). The release declares nothing in the lakehouse (owner, 2026-12-11: the lakehouse declares the workbench's access; a client never grants itself): what it needs there is asked in `deploy/lakehouse-tenant.yaml`, the lakehouse's own resources (`sjobod.dev/v1alpha1`) in the namespace Sjöbod's operator declares the estate's tenants from (`default`), which the estate's administrator applies with Sjöbod's `make k3s-tenants`: the project `workbench` (administered by the dev Dex's alice), its warehouses `annotations` (the publish warehouse) and `workbench-demo`, its pods' grants (the annotator's `writer` on `annotations` and `reader` on `workbench-demo`, the viewer's `reader` and the demo loader Job's `writer` on `workbench-demo`, each naming its pod outright, `kubernetes~system:serviceaccount:workbench:workbench-<account>`), and, as a development fixture, `reader` on `workbench-demo` for four of the dev Dex's five people (erin, the dev estate's one non-reader, left out, as the `demo` source leaves her out). `make chart-check` holds the file to the dev overlay's render (`scripts/lakehouse_tenant.py`), which itself renders no `sjobod.dev` resource; what a deployment needs of any lakehouse, and the dev estate's cutover from a tenant the release declared, are docs/DEPLOY.md § What the workbench needs from a lakehouse. Its pods hold no grant on any other warehouse. What it asks of Sjöbod's own releases is not installed from here either: its Dex clients (`deploy/dex-client.yaml`) and its export bucket and policy (`deploy/lakehouse-client.yaml`) are values Sjöbod's installs are handed (docs/DEPLOY.md). The dev release also reads demo data of its own, the source `demo` (the corpus, recordings and films `make local` seeds), from a claim a Job fills with `scripts/seed_demo_corpus.py --once`, which writes each demo dataset the claim lacks and keeps the rest (a marker per dataset under `.seeded.d/`) (`demo.enabled`, `chart/templates/demo.yaml`), read-only like every source but a lakehouse and marked `annotatable: true`, so its items are sent to a project and labelled there. The four datasets as `scripts/seed_demo_corpus.py`'s `DATASETS` defines them are loaded unstamped into the lakehouse (without what the seed's own steps add to the `demo` copy: the corpus's query vectors, its 20000 × 14000 sheet, its pages' thumbnails and its synthetic knowledge graph, since the loader never adds a row or a column to a table), under `workbench-demo$demo`, by a Job running `python -m scripts.load_demo_lakehouse` as its own pod (ServiceAccount `workbench-demo-load`, its projected token) through the catalog's doors (each table one `CreateTable`) (`demo.lakehouse`, `chart/templates/demo-lakehouse.yaml`): it writes only what the lakehouse lacks, brings the tables it wrote from an earlier version of a dataset's definition to the current one in place, together, and leaves and names, failing, any other table at a demo table's name that is not as it writes it |
| The chart's renders | `make chart-check` (lint, the dev overlay, a platform's, a release with no lakehouse and one with sign-in off, and every misconfiguration the templates refuse, each rendered and failing with its own message: `scripts/chart-refusals.sh`) |
| The alert rules' tests | `make alert-rules-check` (= `dagger call alert-rules`, a CI gate of its own): the pinned promtool checks `chart/files/alerts/rules.yml` and fires and quiets each rule on `tests/alerts/rules_test.yml`; `tests/deploy/test_the_alert_rules_name_what_the_services_export.py` holds the rules' and the dashboard's names to what the services export |
| Tests (no live stack) | `make test` (= `uv run pytest -m "not e2e" -n 8 --dist loadgroup`: the tests that ask Ray Serve share one Ray on one worker, `xdist_group("ray-serve")`) |
| One test | `uv run pytest services/<svc>/tests/<file>.py::<test>` |
| Lint, format, type-check | `make check` (its `make lint` runs `make forbidden-names` and `make sjobod-contract` too: the vendored contract, `docs/sjobod/`, against the lakehouse as deployed, else Sjöbod's `main`, failing when a door `docs/sjobod/used-doors.json` declares changed; `scripts/sjobod_contract.py`). Sjöbod's repository is the host's setting, never git's: `export SJOBOD_CONTRACT_SOURCE := <a sjobod checkout's path, or a git URL>` in `~/.config/workbench/local.mk` (`HOST_SETTINGS`); unset, or with no network, it fails (exit 2, naming the setting, or "could not be read"): there is no switch to skip it, so every gate run compares |
| Vendor the lakehouse's current contract | `make sjobod-contract-refresh`: writes it into `docs/sjobod/`, then runs `make dev-live-suite` against that lakehouse; record the commit in `docs/sjobod/PROVENANCE.md` |
| The authorization model's tests | `make fga-test` (= `dagger call fga-test`); after editing `model.fga`, `make fga-model` |
| The pinned OpenFGA server for the suite | `make openfga` (exported through Dagger to `.localbin/openfga`) |
| The pinned PostgreSQL for the suite and the local stack | `make postgres` (the server tree exported through Dagger to `.localbin/postgres`, `scripts/postgres-server.sh`) |
| The pinned OpenBao (the secret store) for the suite and the local stack | `make openbao` (the binary of `.dagger/main.go`'s `OpenbaoImage` exported through Dagger to `.localbin/bao`; `tests/openbao.py` and `scripts/local_secret_store.py` run it as `bao server -dev` with the workbench's objects from `deploy/openbao-client.yaml`) |
| Frontend gates | `make frontend-check` (check, lint, fmt:check, vitest, knip) |
| The app's Playwright suite, or one spec or test of it | `make app-e2e SPEC=<spec files or paths> GREP=<title regex>` on the host (the e2e build, then `playwright test <SPEC> -g <GREP>` in `frontend/app`), or `make dagger-e2e SPEC=… GREP=…` in the gate's container (`dagger call app-end-to-end --spec=… --grep=…`); with neither the whole suite, and with `GREP=@journey` the critical user journeys (`docs/agents/journeys.md`: sixteen, each test's title ending in its tag). SPEC and GREP are read from the command line only, never the environment, and reach Playwright as typed (an apostrophe or a `$` included). Each waits for the host's one Playwright lock (`flock /tmp/workbench-playwright.lock`, `E2E_LOCK`): one run at a time on a host, so a builder runs the spec it touched this way and never `playwright test` or `dagger call app-end-to-end` bare (CI, with no host to share, calls the latter). Every port the suite listens on lies in a window of 16 from `E2E_PORT_BASE` (4310: the edge there, `serve.ts` at +1, the atlas's example app and its table's server at +2 and +3, the graph's at +4 and +5, the image's at +6, the mocks at +11 to +14; `frontend/app/e2e/ports.ts`), so a run never meets a foreign server on its ports, such as another session's stack, which off CI it would reuse as its own; two bases 16 or more apart never share a port. Under `CI` a test that passes only on its retry fails the run (`failOnFlakyTests`) |
| The app with hot reload | `make app-dev` (vite on :5173, `/api` proxied to `WORKBENCH_EDGE_URL`, the local stack's edge on :8700 by default) |
| What a canvas costs | add `perf=1` to the address (kept for the tab until `perf=0`): each WebGPU canvas shows a readout of its frames in the same six phases (wait, prepare, upload with its calls and bytes, encode, the GPU's own time where the adapter offers timestamp queries, and done), what it drew, its rebuilds and its stalls, by one wrapper (`frontend/packages/gpu/src/frame.ts`; `frontend/packages/gpu/src/perf.ts` holds the switch and the page's own readings; nothing is measured with it off). "Copy readings" also carries an item's opening and each edit as spans, the work done off the frame, the browser's long animation frames and the intervals between animation frames. `uv run python scripts/readings/stress_items.py` makes pictures of 50, 500 and 5,000 annotations, the demo's 20000 × 14000 sheet with 10,000 and a video with tracks on the local stack only, and `make perf-readings` runs the gestures in `frontend/app/perf/gestures.ts` on them, one JSON per case under `perf-readings/<commit>/` (a recording, never a gate). `docs/PERFORMANCE.md` says what each number means and holds the baselines, the last on pixi and every case since; a software adapter's numbers say nothing about a real GPU |
| What read-only SQL costs | `make sql-readings`: read-only SQL over the scale datasets by each candidate engine, each case a process of its own under the load rule, one JSON a case under `perf-readings/<commit>/sql/` (`docs/PERFORMANCE.md` § Read-only SQL over a dataset's tables). A recording, never a gate |
| What many people at once cost | `make people-readings`: 1, 10, 50 and 100 people (`PEOPLE`), each signed in as themselves, reading and then labeling (`PEOPLE_VISITS`) the 1M-row scale dataset on two copies of each service under a pod's limits, over a stand-in lakehouse that delays and counts what it is asked (`scripts/readings/people_readings.py`, ports 8808 to 8819), one JSON a case under `perf-readings/<commit>/people/`; `PEOPLE_CODE=<checkout>` reads another checkout's services, so a change is read before and after (`docs/PERFORMANCE.md` § Many people at once). A recording, never a gate |
| What live updates cost with many people | `make live-readings`: the labeling visit of `people-readings` by 100 people in one project (`LIVE_PEOPLE`), with its live updates off and on (`LIVE`), in a small project and in one of 100,000 items more (`LIVE_ITEMS`), with more people who only have its Items open (`LIVE_PAGES`), on two annotator copies under a pod's limits, one JSON a case under `perf-readings/<commit>/live/`; `LIVE_CODE=<checkout>` reads another checkout's services (`docs/PERFORMANCE.md` § Live updates with many people). A recording, never a gate |
| What a publish and an export cost | `make publish-readings`: a project of `PUBLISH_LABELS` labels (50,000 and 1,000,000), `PUBLISH_EACH` an item (20), published, exported and both at once by one annotator in a control group with a pod's limits, while a person saves: its memory, whether it was killed, the time, and each save's wait, one JSON a case under `perf-readings/<commit>/publish/`; `PUBLISH_CODE=<checkout>` reads another checkout's annotator (`docs/PERFORMANCE.md` § A publish and an export of any size). A recording, never a gate |
| What an item's published labels cost | `make label-readings`: one item's labels, the same again, a whole document's, the list of publishes and the count of labels whose item is gone, on a publish of 1,000,000 labels written once under `LABEL_CATALOG`, on the disk and in the pinned RustFS behind a delay, without and with an index on `item_keys` (`scripts/readings/label_readings.py`), one JSON a case under `perf-readings/<commit>/labels/`; about a minute (`docs/PERFORMANCE.md` § An item's published labels). A recording, never a gate |
| What the data path costs at scale | `make scale-readings`: writes the synthetic datasets `SCALE_CATALOG` lacks (default `$TMPDIR/workbench-scale-catalog`, outside git; `python -m scripts.readings.seed_scale_corpus`: `scale~m1`, 1M rows; `scale~m1f`, 1M in 500 fragments; `scale~m10`, 10M; stamped like the demo's page corpus with an atlas, no page pictures, every value from one seed; a marker per dataset names the generator's version, and a dataset whose marker names another is written again), after refusing a port in use on the standard library alone (`scripts/readings/scale_stack.py`), then for each starts the local stack on ports 8800 to 8807 and 9800 reading only them, with the media image's allocator settings and none of the shell's `WORKBENCH_*`, store or seeding settings, its database and logs under the catalog, and takes the server readings (the atlas's chunk list and chunks, table, sorted and full-text pages and search's full-text search, each on a stack that answered nothing and again, 1 to 64 readers, the viewer's memory after each), the viewer's memory over sorted pages on a new stack, and the atlas in Chromium on the machine's GPU against a cold then a warm server (`frontend/app/perf/scale.ts`), and stops it, on SIGTERM and SIGHUP as on Ctrl-C (`python -m scripts.readings.scale_readings`): one JSON per case under `perf-readings/<commit>/scale/` (or `SCALE_OUT`, with `SCALE_RUNS=n` as `run-1` to `run-n`), each started only under a one-minute load of 6, a browser run that fails named at the end and the reading exiting 1. `SCALE_DATASETS`, `SCALE_PHASES` narrow it. `SCALE_STORE=s3` writes and reads them in the pinned RustFS (`make rustfs`, on 8808, read anonymously, no credential given to the stack) behind a proxy on 8809 that delays each request by each of `SCALE_LATENCY_MS` (0,20) and counts the requests and bytes the store answered (`scripts/readings/scale_store.py`). A recording, never a gate; the baseline's folder, its layout, the one command that takes it, its spread and what it did not measure are `docs/perf-baselines/2026-12-07-scale/NOTE.txt` and `docs/PERFORMANCE.md` § The data path at scale |
| The live lakehouse suite | `make dev-live-suite`: the annotator's suite against the dev estate's real lakehouse (`services/annotator/tests/live/`), signed in as a person through the development-only client `workbench-dev-live-suite` that `deploy/dex-client.yaml` declares; its addresses and the test client's development secret come from the declaration and the dev overlay, and it publishes on a token of the annotator's ServiceAccount it asks the cluster for (`scripts/dev_live_suite.py`). `make sjobod-contract-refresh` runs it after every refresh; run it too when publish changes. Besides the whole drive, it loses the answer of a publish's create through a loopback proxy and reads back that the resend carried the same key and bytes, the table holds one commit with the run's provenance, and the key has a record bound to that request (another request under it is refused 400, code 13), inside its own scratch tenant |
| Build an image | `make image NAME=<stem>` (= `dagger call image --name=<stem>`) |
| The CI gates locally | `dagger call lint --sjobod-contract-source=<Sjöbod's git URL>` (CI passes the repository variable `SJOBOD_CONTRACT_SOURCE`, else `sjobod` beside this repository under the same owner), `dagger call test`, `dagger call frontend-check`, `dagger call app-end-to-end` (on a host, through `make dagger-e2e`, which holds the Playwright lock) |

## Repository layout

Two language-pure planes, as in Sjöbod; never blur them.

- `packages/workbench`: the ONE Python library the services share (import `workbench`), no entrypoints, no extras: what two or more
  services share, and nothing one service alone uses (that lives in the service, as Sjöbod's ADR 0224 puts it). THE app
  factory every service is built by (`workbench.app.make_service_app`), with its exception handlers, middleware,
  probes, drain and telemetry; governed auth and settings (`workbench.governed`); what the viewer, search and annotator
  compose onto that factory (their shared settings, lifespan, readiness and dataset registry, `workbench.media`,
  `workbench.lancekit`); and `workbench.sources`, the declared sources. Its one layer contract (the annotator's
  project and task machines import no `workbench.lancekit`) is the root `pyproject.toml`'s `[tool.importlinter]`,
  run by `make lint` and `dagger call lint` (`lint-imports`). Every dataset is a namespace of a declared source opened
  through lance-namespace, as the caller on a lakehouse (on the credentials the catalog vends) and with no token anywhere
  else: the workbench holds no store key.
- `packages/lance-atlas`: the atlas's reads (import `lance_atlas`, #94): the manifest, chunks, sample and distributions of
  a space over a Lance dataset its caller opened, on pylance, pyarrow, numpy and Pydantic alone. A library of its own and not a part of
  `workbench`, because an app that is not the workbench uses it: it imports nothing of the workbench, authorizes nothing,
  keeps nothing and speaks no HTTP (two import-linter contracts). The viewer calls it through
  `viewer.services.atlas_reads`; `examples/atlas` is an app that uses it on a table it opens itself, its page `frontend/examples/atlas`
  on `@workbench/atlas`, in no image and no release; `examples/graph` is its like for a graph, two tables asked in Cypher
  through lance-csr, its page `frontend/examples/graph` on `@workbench/graph`; `frontend/examples/image` is static files on `@workbench/image`, one
  page that draws labels and one that only shows them, and `frontend/examples/timeline` three on `@workbench/timeline`: marks drawn
  on a recording, two recordings only shown, and a film (`scripts/make_timeline_example.py` made its sounds, its film and their Arrow files).
- `services/`: runnable Python. `viewer`, `search`, `annotator`, `derive` (the one parser of stored media, holding no
  grant: ADR 0043), each with its own `tests/`.
  - The annotator keeps its projects, tasks, drafts and claims, and the saved views people share, in its own PostgreSQL (`annotator.state.store`, psycopg 3
    with its pool, plain SQL over `state/schema.sql`, applied once a release by the migration Job `python -m annotator.state.migrate` as the migrator role that owns it, a hook before the pods roll, while each pod only checks the schema's revision and refuses another, its request role owning nothing; ADR 0042): each row holds its Pydantic
    document as JSONB beside the columns a query locks or filters on. Those columns are stored generated columns, and a
    stored value is never stale by construction: each is declared through `annotator_declare_generated`, which drops and
    adds it again (computing it for every row) when the expression the database holds is not the declared one, and every
    function a column calls is named by its body (`annotator_declare_function`: `<base>_<12 hex of the SHA-256 of the body
    with its whitespace normalised>`, which a column's expression names as `{{<base>}}`). So a function's body is edited
    freely: a cosmetic edit keeps its name and changes nothing, a real one gives a new name whose columns converge (every
    row computed once), and the functions no column calls any more are dropped in the same apply. An item is one row of
    one table of a dataset (`tasks_one_item_per_table_row`; one that names no table is of its default search's). A project's classes are stored once a version (ADR 0055; `ontologies`, a
    version named by its content's digest and never written again): a project names the one it has now, a task the one it
    was started with, and one nobody has started none, so a change of the classes reaches it with no write; the store puts
    them on each task and project as it reads (`_tasks_of`, `_projects_of`), and tasks of one version share one object,
    which nobody changes. A transition is one transaction that locks the
    project row, then the task row, and applies the pure machine (`annotator.projects.machines`); counts, the task index and
    `may_publish` are queries; a lease is a holder and an expiry, read as released once past it against the database
    clock, with no timer. Publishes and exports run in the background under a
    lease on their own row, a project's or an export's (`exports`), driven by one runner
    (`annotator.projects.runner.Runner`): handed over by the door that starts them, which answers before they are written (202
    for an export), renewed by a heartbeat, and claimed by any replica's sweep (about every 30 s) once a run stopped renewing;
    a replica drives at most `ANNOTATOR_RUN_CONCURRENCY` at once, and a run claimed three times with no batch written between
    ends failed, saying so. A run reads its project about 4 MiB of items at a time (`annotator.projects.parts`), first to plan the
    batches, which it records once, then each batch's own items as it writes it; each read is a short transaction, none
    open while the lakehouse or the store is waited for, and parsing and building are done in a thread. Reopening an
    item, giving a skipped one back or opening the project ends its unfinished exports in the same transaction. Its tests run
    on a real PostgreSQL (`tests/postgres.py`, `state_database`; `services/annotator/tests/conftest.py`'s `state_app`).
  - **Live updates** (ADR 0040 and 0054; `annotator.live`, `api/v1/endpoints/live.py`, the app's `#lib/api/live.svelte.ts`): a
    write of a task, its draft, a project's items or its state announces ids on `annotator_live` in its own transaction
    (`pg_notify`), each replica hears it on one listening session outside its pool, and `GET /projects/{id}/live`
    streams server-sent events the app reads with `fetch` under the person's token. Each event is judged for its
    receiver when sent (`can_view` again, and `tasks.may_read_work` for a draft), at most one round of a project's
    changes every 0.5 s, each round's tasks read once and its receivers asked about together
    (`Authorizer.check_together`), no answer kept; a frame names what changed and, of a task's record, only its state and
    holder, a save's renewed lease said as `renewed`. The app reads at the doors the items a change names that concern the
    page (`GET /projects/{id}/tasks?task=`, `#lib/projects/live-list.ts`), never its list again, and the counts of the project
    and its views and what only the whole list says seldom, however many people work (every 2 to 15 s, `seldom`). A stream ends with its token. The canvas reads another person's save, or,
    holding unsaved edits, keeps them and says so. Whether the stream is connected is said in the status bar
    (`#lib/projects/ProjectStatus.svelte`, `#lib/shell/live-status.svelte`); with it lost the pages read on focus.
  - **Sampling** (ADR 0027, 0034, 0035; `annotator.sampling`, `annotator.sampling_reads`, `api/v1/endpoints/sampling.py`):
    a project's `sampling` (`off`, `least_sure`, `least_alike`, `mix`) and `sampling_model` order its queue
    (`GET /projects/{id}/tasks?sort=sampling&include=sampling`, the filters `scored=false` and `measured=false` for the
    items lacking a number) and are read when a list is ordered, never captured on an item. A score (the doubt, 1 less a model's
    confidence) and a novelty (the cosine distance to the nearest labelled item of the same table of a dataset, the latest 500)
    are rows of their own beside the task (`samplings`, `novelties`), written by doors that touch no task, claim or
    draft, in a person's own request: `POST /projects/{id}/sampling/reads` reads up to 50 items' scores from their
    dataset's score column (`Declared.sampling.scores`, a column and its model) and measures them in the embeddings
    the dataset declares (`sampling.embeddings`, else the first vector binding of the search that lists them; a table with neither measures nothing), asks no model, and
    says in `notes` what a dataset lacks; `POST /api/sampling/<unit key>` asks the endpoint about one item no column
    scored. A score by another model than the project names now reads as none. `POST /projects/{id}/sampling/proposals`
    ranks the candidates a sender has in hand (at most 1000; doubt from the score column only, k-center greedy over
    the embeddings seeded with the labelled items) and keeps the proposal a day; a send naming it
    (`SendItemsRequest.proposal`) stamps each item's `chosen` (by sampling with its reason, or by the person), which a
    sender cannot state. The demo page corpus carries a score column by the stand-in's `stand-in-scorer` and an
    embedding per page (`scripts/seed_demo_corpus.py`, added in place to a volume seeded before).
  - Every answer of the viewer and search that read a table says what it read in one response header, `X-Read-Summary`
    (`workbench.lancekit.read_summary`, `docs/design/data-path.md` §10): a door reads rows through that module's `scan` or
    `scan_batches`, calls `unmeasured` where it reads in a way Lance counts no bytes for (`take`, a blob, a zone
    map), says what was asked in words (`asked`) and names a bound that cut it (`cut`); the header, its bound and what a
    kept answer says are that module's and the answer store's, never a door's. It names only what the caller's own read
    opened, and is logged and kept nowhere; of it a trace holds each table, its version, the rows, the bytes and the bounds
    met, never the words or the columns asked.
  - The labels published from a dataset are read by the viewer as the person (`viewer.services.published_labels`): `GET
    /api/datasets/{id}/labels` lists the publishes, `.../labels/item?key=&search=&table=&version=` answers one item's labels (`search` the one
    that lists it: one key in two tables of a dataset is two items) as
    Arrow in the columns the canvas draws from (at most 10,000 labels and 16 MiB, read a label a batch and, of files past 32 MiB, in the scan slot, so at most two
    labels' cells are held whole whatever the table's writer left, `docs/design/data-path.md` § An item's published labels;
    what a bound left out said), kept in the answer budget, and `.../labels/gone` counts, when asked, those whose item the dataset
    no longer has, holding 16 bytes an item. The labels table is held open for the person as a dataset's tables are and
    asked of in every request (`DatasetRegistry.table`). A lakehouse's lineage names the tables written from the dataset's
    (`/management/v1/table/{id}/downstream`), but none for an item sent with no version of its table, nor for any other
    source's, so the app asks the annotator too, for every dataset (`GET /published`, those of projects the caller may
    view, with the names of who worked on them), and names those to the viewer; one publish is listed once, by its id.
    A table is labels only by its own schema metadata, and one the person may not read is left out with no word, an
    incomplete lineage answer too (logged alone),
    since saying so would tell of it. One of a format this release does not read, or that lacks a column its format has, is
    named with why and not drawn. No index is written by a publish; one on `item_keys` answers one item's labels where it
    is, and none answers a whole document's, which a recording or a film asks for (`docs/PERFORMANCE.md` § An item's
    published labels).
  - The viewer answers a document's waveform (`GET /api/datasets/{id}/documents/peaks?key=`,
    `viewer.services.waveform`; a document's key is always in the query, never in a path, since a slash in it would end a
    path's segment), and parses no media: it authorizes the person's read, signs a link for the one cell
    (180 s) and asks `derive` (`services/derive`, ADR 0043) on its pod's projected token for `derive`'s audience
    (`VIEWER_DERIVE_*`). `derive` holds no grant (no secret-store, database, OpenFGA or lakehouse identity, no mounted
    token), verifies that token against the cluster issuer's key set, reads the cell back through the viewer's signed
    media door, and decodes it in a process of its own under an address-space limit (`DERIVE_DECODE_MEMORY_BYTES`): a
    decode past it fails that request with 422 naming the bound. The blob is streamed through PyAV (FFmpeg's demuxers
    and decoders as a library, no ffmpeg binary; the viewer's image carries neither, and its build refuses either),
    decoded at its own rate with no resampling and reduced to each bucket's negative peak, positive peak and RMS as levels on a decibel
    scale (`levels`, three bytes a bucket over `floor_db`, -60, to 0 dBFS), at most 360,000 buckets, each the fewest whole samples that keep the recording within that many and never under a
    millisecond's (an hour: just under 100 buckets a second; under six minutes: 1,000), counted from 0 on the media's
    own clock as a media element counts it, a soundtrack that starts later answered as silence until it does (the answer, Arrow, names the stream's
    `sample_rate` and the `samples_per_bucket`, so a bucket's edges are sample numbers; an answer of `derive`'s that
    breaks a rule of `workbench.derived_media.Peaks` is a 502 naming the rule, and nothing of it is kept), bounded in bytes read, seconds decoded and time (`cut` says which stopped it), kept in the shared answer
    budget so a document version is decoded once, the decode bounded by `derive`'s own decode slots and memory limit
    rather than the viewer's derived build slots. Measured 2026-12-01 on a 63-minute AAC
    soundtrack in a 209 MB MP4: 2.3 s, 50 MB of memory, a 1.4 MB answer; the video plays while it is built.
  - The viewer answers a recording's spectrogram the same way (`GET /api/datasets/{id}/documents/spectrogram?key=`, its
    plan, and `.../spectrogram/{level}/{tile}?key=`, a tile; `viewer.services.spectrogram`, `derive.spectrogram`,
    `docs/design/renderer.md` §5.2): behind the same read and signed link, built by `derive` in its decode slots, as 96
    mel bands from 0 Hz to half the stream's rate by base columns of a hundredth of a second, one byte a cell on a
    decibel scale over `floor_db` (-100), never a mean over channels (a column the build reads the sound for is in each
    band the loudest channel's mean power, and a level above the coarse one the mean of the two columns under it);
    levels halve from column 0 up to the first that fits one tile of 4,096 columns, and at least to the coarse level. The coarse levels
    (from the first within 16,384 columns) are built in one pass and kept in the answer budget, so each tile of them is
    cut from what is kept; a finer tile is decoded for its own stretch alone (a seek, half a second of pre-roll, placed
    by its first decoded frame's own time) and kept too, and a kept one is answered before the coarse levels are asked
    for. Each build is bounded in bytes read, seconds decoded and time, and says which stopped it (`cut`); the viewer
    holds what it reads of `derive`'s answers in `DERIVE_READS` slots of 24 MiB each, refuses an answer past its door's
    cap (`workbench.derived_media.ANSWER_JSON_BYTES`) and a tile shorter than its stretch that names no cut. Media with
    no sound stream answers a plan with no sound and no tiles; a silent stream is drawn, dark.
  - The viewer serves media to `<img>` and `<video>`, which send no token, through short signed URLs and through nothing
    else (`viewer.api.v1.endpoints.signed_media`): `POST /api/signed-media` (DPoP) resolves each cell by the person's own
    read, asks once whether the viewer itself may open its table (a link to one it may not is refused then, saying so),
    and has the secret store sign it with its transit key (`VIEWER_MEDIA_LINK_*`); `GET /api/signed-media/{token}`,
    once the token's signature verifies against the key's public version it names, reads exactly that cell, at that version, as the
    viewer's own identity (the link is the permission; the cell's handle is kept for the link's next range,
    `ServiceReads`, every check made again), sandboxed, and immutable where the table holds the bytes: a file a row only
    names is asked for again before each use, by a tag of the file as it stands. A dataset may declare a
    thumbnail beside each frame (the descriptor's `frames`, `workbench.lancekit.descriptor.FrameBinding`: columns of the
    table the frames are read from, `thumbnail` small enough to be plain inline `binary`), signed under a role of its
    own, `frame_thumbnail`, which answers a row that holds none with its frame. What draws a page small asks for that role
    where the item's own dataset declares it (`DatasetView.frameTileRole`): a hit's tile, an item's tile in the items
    table, its grid, its quick view, the Label grid and the filmstrip (`taskTileUrl`), and the Atlas's pictures. The canvas,
    the player and assist read the frame. A dataset of still pictures that declares no frames has each document for its
    frame, and one with no thumbnail for its thumbnail (`DatasetDescriptor.documents_kind`).
- `frontend/`: the bun workspace root (`package.json`, `bun.lock`, `knip.json`, oxlint/oxfmt config, `patches/`).
  - `frontend/app`: THE app (#9): one browser-only SvelteKit 3 single-page app (adapter-static, `ssr = false`, no
    server code), served by its own `serve.ts` with the strict CSP as a header; `edge.ts` beside it stands in for the
    Gateway, for the Playwright suite (its mock services) and the local stack (the real ones). It signs in with PKCE on the
    workbench's public client (oidc-client-ts), binds the tokens to the tab with DPoP (an in-memory, non-extractable
    P-256 key) where the provider's discovery offers it, renews a session with its refresh token, and calls each service same-origin at the public base `/config.json` names (`services`), which is also
    what every proof's `htu` names. Explore (`#lib/explore`, `dock`, `atlas`, `graph`, `plain`, `topics`, `describe`, `schema`, `gallery`, `read-list`, `query`, `/datasets`) and
    Annotate (`#lib/canvas`, `#lib/projects`, `/projects`) import none of each other's code, and the shared modules (`#lib/api`,
    `media`, `labels`, `shell`, `home`, `identity` and those at `#lib`'s top) import neither; only the root layout and the sign-in pages,
    which assemble the two, import both (oxlint's `no-restricted-imports`, `frontend/.oxlintrc.json`, in `make frontend-check`). Its data layer is `#lib/reads.svelte.ts`; its fetch seam is `#lib/api/client.ts`
    (which tells the tab's list of reads, `#lib/api/read-log.svelte.ts`, of each read of the viewer or search and what its answer's `X-Read-Summary` says it read, the last 500, in the page's memory alone: the Load times panel lists them, a gesture's reads as one line, and a panel whose read was slow opens it from its footer),
    which `@workbench/explorer-api` also calls through (`#lib/api/explorer.ts` installs it); every media element's
    link comes from one batched loader (`#lib/api/media-links.svelte.ts`); its explorer is `#lib/explore`; its viewers, shared by the explorer's player and the labeling canvas and importing neither, are `@workbench/timeline` (the time strip, the transport, a film's frames), `#lib/media` (the synced transcript, where the media comes from) and `@workbench/image` (the WebGPU image stage with fit, zoom and pan: its picture drawn by its own renderer, `stage/picture.ts`, a surface on the app's one device, decoded in a worker and mipmapped, with the labels over it as layers of its one pass (`labels/`, `AnnotationLayer`; read only in the Player, `ImageLabels`) under a plain element that takes the pointer; a recording's transport, whose scrubber takes an overlay on its time axis; the synced transcript); its dock is
    `#lib/dock/Dock.svelte`, the design system's (`@ui-kit/core/dock`, ADR 0052, whose operations, `@ui-kit/core/dock/layout`, focus and scroll kept, autosave and popout windows are changed there; a link followed in a popped-out panel, its dialogs included, opens in the page, `onfollow`) over this app's panels, with the app's own part, which panels there are, where a view opens and the inspector, in `#lib/dock/layout.ts` (horizon-layout 2.1.1, unpatched: its tabs carry the WAI-ARIA semantics and a popout window mirrors the page's stylesheets and `<html>` theme itself; a popped-out panel's sizes and animation frames come from its own window, `@ui-kit/core/element-size`, never `bind:client*` or the page's `ResizeObserver` or `requestAnimationFrame`, which oxlint refuses in the dock's panels; while any panel is out the dock keeps one home arrangement, every popped-out panel docked, and shows it with those panels closed, so a closed or blocked popout docks its panel again exactly where it stood, with the focus; a docked edit meanwhile is carried into home by one rule, and home is what is stored and saved as a view, since a popout window closes with its page: `popOut`, `dockBack`, `homeOf` of `@ui-kit/core/dock/layout`). A dataset is ONE dock (`/datasets/[id]`), whose
    panels of all items and of the tables the sidebar lists too (`#lib/nav.ts`, below; `isPlace`: not what shows the item selected, which opens with the selection, nor Load times), under one set of headings with one line each of what it is for (`PANELS` and `panelGroups` in `#lib/dock/layout.ts`): of all items Results (Rows on a plain table), Atlas (`#lib/atlas/DatasetMap.svelte` around the map of `@workbench/atlas`, a plain table's too), Graph (`#lib/graph`) and Tree (`#lib/topics`), of the selected item Player, Values (its id `row`, called Row here) and Similar (its id `neighbours`), of the tables Query (`#lib/query`), Schema (`#lib/schema`) and Load times (its id `reads`, `#lib/read-list`),
    each opened from the dock's "open a panel" menu, which says under each what it is for and lists a panel the dataset cannot feed disabled with its
    reason in that place; the reasons are `panelGates` in `#lib/explore/pane-capabilities.ts`, and an open panel the
    dataset cannot feed shows the same reason. Every panel is one frame (`#lib/dock/PanelFrame.svelte`): one toolbar
    (a named group, "<panel> tools", one line at any width, two for Results, whose search box has its own) whose groups
    come in one order, search or scope, filters (a filter, a topic, a node or a selection is a chip with its remove,
    `#lib/dock/FilterChip.svelte`), view, more, all of one button look, and More one menu holding what is asked for less
    (refresh, saved searches, settings, display, set-up, Ask in Cypher, and on Results and Rows Download CSV, the rows listed
    written in the browser from what the panel holds, `#lib/csv.ts`, no request made: RFC 4180 in UTF-8 with a byte order
    mark, a null an empty field, a text a spreadsheet would run given an apostrophe) and on every panel its Help (`#lib/dock/PanelHelp.svelte`;
    the search's own for Results), popovers and menus opening in the panel's own document, a popped-out one's included
    (bits-ui's portal target); a toolbar that would hold More alone holds its entries instead. Each button carries a word,
    except the grid's per-row steps, a chip's remove and the footer's page arrows. And one panel footer ("<panel>
    footer"): what the panel shows, a polite status announced once it has settled; what a bound or a sample left out,
    and the notes that are not something left out, in one tooltip; how long the read of it took, only where that was
    slow (`SLOW_MS`, a second), pressed for the list of loads; and the one
    action on what is listed or selected (`#lib/dock/panel-footer.ts` words them). A panel is one quiet surface: no line
    between its parts but at the edge of a scrolling body more lies past (`cut-lines`, `app.css`), its group's controls
    shown while the pointer or the keyboard is in the group (the dock's theme), and all that lies over a canvas in one
    look (`over-canvas`). Every line of the frame fits its
    width by measurement, never by a breakpoint (`#lib/dock/fit.ts` decides, `fit.svelte.ts` measures a hidden copy
    of the line whenever what it holds changes and watches its width, `FitItem.svelte` is an item declaring its steps
    and their order): an item gives up what it must, in the order declared, and takes it back when there is room, each
    step one of a word dropped to its icon (the word then its name and its design-system tooltip, on hover and focus,
    `FitTip.svelte`), shorter words, a move into More (chips into the Filters button's count, listed and
    removable in its popover), a cut to a floor (or its own width where that is less) with its whole text as its
    tooltip, or hiding; no item's width depends on the panel's (one the panel's width decides on, the Atlas's Legend,
    is drawn or not), and an item holding the focus or an open popup is never moved into More until it lets go. In the toolbar the view
    modes' words and More's own (its "…" stays) go first, then the secondary view controls into More (Pictures, Colour by, the grid's columns, then
    the Graph's views, the Tree's layouts and whether Query draws its answer, and last the Atlas's choice of map), then the chips and the scope are cut (a tree's path folding its levels
    above behind one ellipsis, so the level shown stays whole); More, Filters and a selection's count stay. In the
    footer the action takes its short words first ("Send 20 items", its whole name kept), then the time hides, then
    what was left out folds to its mark, and the count gives way last. Page arrows show only past one page. The tables a panel lists (Rows, the hits, the documents) are drawn one way (`#lib/dock/table-look.ts`), and what a list waits for is placeholders in its own layout, the page shown staying while the next is read. A panel with
    nothing to say has no footer: the Player, whose header names what is open and says a load that failed or was slow
    (`SlowLoad.svelte`, a footer's too: "Took 2.3 s", which opens Load times), and Row with nothing selected. A read's time is measured in the app from its request to its answer parsed: a read
    of `#lib/reads.svelte.ts` at its one seam (`read().ms`, and `timedRead` for a caller awaiting it), a read made
    outside it by `timed`, and the atlas's chunks from the first fetch of a load or a moved view to the last arrival
    shown. A map's or a treemap's tools are its panel's, drawn from a value the map hands up (`#lib/atlas/atlas-tools.ts`,
    `#lib/topics/tree-view.ts`), never from anything the map draws. On a plain table the Atlas, Graph and Tree are `Plain*Panel.svelte`,
    offered as "Set up…" where the table's columns could feed them (`plainGates`) and holding their set-up in
    `#lib/plain/plain.svelte.ts`; a set-up naming a column the table no longer holds says so and offers to set up again. A
    dataset's layout is kept per dataset (`#lib/dock/store.ts`); one never arranged opens with the default that fits it
    (`defaultLayout`: its main panel, Results or Rows, on the left with the described views it can feed tabbed beside
    it, or alone where it feeds none; a plain table's views, set-up forms until a person fills them, are not opened, its
    Schema is, beside its Rows).
    The first view opened from there takes a column beside the main panel rather than a tab over it (`bring`).
    Query (`#lib/query`) is a statement beside the names it may use (its toolbar's popover where the panel is narrow), in SQL or, of a dataset with a graph, in Cypher, each a console of its own
    (`query.svelte.ts`, kept across the dock's remounts), opening on one made of the dataset's own tables (`sql-text.ts`) or of the graph its description states (`cypher-text.ts`: a question about one node or word takes it as a
    `$name` the person fills in, `Parameters.svelte`; `demo-questions.json` holds the demo graph's, which the viewer's suite runs). It is written in CodeMirror (`code-editor.ts`, loaded with this panel alone), which
    offers the names at hand (`completions.ts`, `scope.ts`) and marks the place a refusal names; Run (Ctrl+Enter, `QUERY_KEYS`) and Cancel with the time it has run, and under it the page of rows it answered, or why it has none. An
    answer that names nodes can be drawn in their place, on the Graph's own canvas (`drawing.svelte.ts`, `#lib/graph/DrawnGraph.svelte`), and is then the panels' one selection. The last 50 queries run on a dataset are
    kept in the browser, their text, their values and how they ended, never a row (`history.ts`, `past.svelte.ts`); one saved by name is part of a saved view, whose link holds those the view had when it was shared (`saved.ts`, at most 20 a view); a
    statement is in no address.
    Schema draws the dataset's tables as DOM cards joined by SVG wires, or lists the same facts as one table for the
    keyboard, from one read (`datasetSchema`). Where each card and wire stands is a pure function of the schema and the
    width (`#lib/schema/diagram.ts`: documents, then what names them, then the rest, a knowledge graph's tables a group
    under them; every height a constant the card draws to, so nothing is measured), and what each fact is called is
    `#lib/schema/words.ts`, with the thresholds Lance's own compaction uses. A role or a wire of the suggestion's is
    dashed and says so. A plain table's rows open in Rows, a described dataset's items in Results, and any other table of
    it as plain rows in the panel itself. The dataset's description is read and set there (`#lib/describe`): a pane beside
    the tables lists each role with what it names, lit on its table when pointed at (`DescriptionPane.svelte`), says who
    described it, where a person's differs from the pipeline's stamp and whether the pipeline has stamped anew since, and
    clears it after a yes. Who may set it (the annotator's answer, `descriptorStanding`; else the act is disabled with its
    words) edits it with the panel given the whole dock: a role is answered in the pane, on a card, or in the list, from
    the one set of choices the suggestion offers (`form.ts`: `offersAt`, `take`), a suggestion dashed until it is
    confirmed, and the tables are drawn as the answers so far would have them (`draft.ts`). What is answered is kept by
    `describe.svelte.ts` across the panel's remounts, and leaving the dataset with it unsaved is asked first
    (`LeaveDescribing.svelte`). "Check" there counts, when a person asks and never on open, the null keys, the keys several
    rows hold and the references to rows that are not there, over the columns the description that applies names
    (`GET /api/datasets/{id}/check`, `viewer.services.integrity`, `keys_and_references`): Lance streams the columns and a
    64-bit hash of each key is held, at most 16,777,216 rows of a table and the bytes a scan may read, past which blocks
    spread evenly over it are read and the finding says so; a reference is judged against every key of its target; it runs
    in the pod's scan slot, stops itself after 10 s saying what it did not reach, and writes nothing. Its report
    (`#lib/schema/check.svelte.ts`, `CheckPane.svelte`, `findings.ts`) stands beside the tables with when and at which
    versions it was made, marks each column at fault on its card and in the list until the page reads another version, and
    opens the rows it counts through the rows' own filters.
    What is selected is shown in the inspector: Player, Row and Similar as the tabs of one group (a plain table's is Row
    alone, since nothing describes its media to a player and Row previews a cell's picture or sound). A panel that opens
    an item does it in one way (`explore.openItem`), which asks the dock for the inspector at the selection itself
    (`dockControl.inspect`, `inspect` in `#lib/dock/layout.ts`):
    closed, it opens on the right, Player in front (Row where the descriptor declares no media for the items, no
    document media and no frames, `itemsHaveMedia`, unless the address shows published labels, which the Player draws in the item's text; Player else says so), at the share of the width that suits a page, a film or a row
    (`INSPECTOR_SHARE`), the other panels keeping their proportions; open, no tab moves, so the one the reader chose
    stays; its own button closes them all, and the next selection opens it where it stood, maximized if it was, by the
    rule a popped-out panel comes back by. While nothing is selected it is put away the same way (`putAway`: a dock opened with nothing
    selected, an item closed with Escape), but for a panel of it the reader opens, and its place is kept in what is
    stored (`storedOf`); an item stays open, a recording playing on, whatever is searched or picked next, until another
    is opened or the reader closes it. The focus and the scroll stay where they were though the dock mounts a panel again
    or another stood maximized meanwhile, and the address names the open row only while something shows it, so a link that names
    one opens the inspector on it, where Player, Row and Similar each say so in the same words of an item the dataset does
    not hold (`NoSuchItem.svelte`; the document or only the part of it, decided once, `missingItem`, `#lib/explore/item-row.ts`). Row (`RowPanel.svelte`, one component for both kinds of dataset) lists every column
    with its type (the Arrow type its tooltip), its value and, under the pointer or the focus, the design system's copy
    button, a cut value saying what was cut; a described
    hit's row is read whole by its key (`GET /api/row`, answered as a plain table's row door answers), and where the
    Player turns a still-image document's pages, each a row of the row table, Row shows the page shown (`pageShown`,
    `#lib/explore/doc-parts.ts`), its footer saying which row it shows, and the Player's Details
    read that row too where what opened it carries no caption. Similar
    (`#lib/dock/NeighboursList.svelte`, in a maximized Atlas's pane too) lists the at most 100 items nearest the one
    selected (`GET /api/neighbours`, `viewer.services.neighbours`), by the item's own stored vector in the dataset's first
    search vector binding, else `sampling.embeddings` (`nearest.similarity_binding`, the grid's find-similar's too), in the
    distance the column's index was built for, or cosine where it has none, the answer naming which; vectors no index
    covers are judged by the bound a filter is (1 GiB on disk) and read in the one sort or filter slot. It is asked only
    while the tab is in front; an item the list holds leaves the list as it is, any other is asked of; and meanwhile the
    Atlas rings the neighbours, joins them to their item and dims the rest (`crossFilter.map.near`). A dataset declaring no
    vectors has the tab disabled with that reason. A stored
    arrangement or a view opens as it was stored, its inspector once something is selected; one saved without it is not
    changed by the inspector opening by itself (`rearranged`). A dataset's named views (in the header's view picker beside the dataset's name, `#lib/dock/ViewPicker.svelte`, the
    design system's dropdown menu, handed to the shell through `#lib/shell/header-part.svelte.ts`: its trigger names the view
    applied, or says none is, or that the arrangement has unsaved changes; its menu lists them, the applied one checked,
    and offers New view, Save changes and the applied view's acts, and each row a submenu of that view's acts without
    applying it (Share a link, Make default and Delete; Copy link and Stop sharing on a shared one), Delete and Stop
    sharing after a yes in an alert dialog, a link shown and copied in a popover on the picker, what an act did said beside
    it, and only a refusal, or what a view or a link could not bring back, in a line above the dock;
    `#lib/dock/views.svelte.ts`) are the arrangement, a plain table's set-ups, the search, filters, node or graph's entity its rows listed and the queries saved in it,
    several per dataset, one of which may be its default, which it opens with when no link says otherwise. A view is kept
    in its owner's browser until they share it (ADR 0022): the annotator's `/views` doors keep a copy and give it a link,
    `/datasets/<id>?view=<view_id>`, which opens as a read of the dataset under the reader's own rights (the link grants
    nothing), applied through the same checks as a stored view, saying by name a table or column it names that is gone
    (`#lib/dock/view-fit.ts`); the owner's shared views are listed to them alone, in any browser, until they stop sharing, and one shared again unchanged keeps the link it has. A graph drawn, stamped or set up, is worked in place (`@workbench/graph`: its `GraphState`, `GraphCanvas.svelte`; the panels draw theirs through `#lib/graph/DrawnGraph.svelte`): a node
    expanded (a double click, E or its menu) adds its neighbours, at most 100, the heaviest first, moving only one that related to nothing till then, and
    collapsed takes them away; the graph is narrowed to a node and its neighbours; the shortest paths between two nodes
    are found (at most 6 steps and 25 paths, `viewer.services.graph_paths`) and one followed, brought into view whole with its names each time it is chosen, clear of the legend and the zoom controls, by the least move that does it (`route-camera.ts`); each, and each node selected, is gone back from and forward to
    beside the zoom, with its detail and the rows listed (`GraphHistory.svelte`, there once a step was taken, never called undo, since Explore changes no data). Its nodes are a listbox worked by the keys of its `graph-keys.ts`, and what a step shows can be the rows listed.
    A person states the graph in the description editor's own part
    (`#lib/describe/GraphEditor.svelte`, `graph-form.ts`), the tables' suggestion filled in where one is, and the Graph
    panel's words, its colours and the questions the Query panel offers in Cypher come from it (`#lib/graph/graph-declared.ts`, `#lib/query/cypher-text.ts`). The panels share one selection (`explore`, the atlas's `crossFilter`, `#lib/graph/graph-explorer.svelte.ts`):
    a topic chosen in the tree is a filter like any other, an entity picked in the graph, or several (a path's, an expansion's), lists the
    rows of the passages the graph says mention it (`POST /api/graph/rows`, never a search for its name; a link naming an entity
    and no search lists them too), and the Atlas lights up every match. **A dataset has one set of filters** (ADR 0053; `#lib/explore/filters`: `Filters.svelte` is the button, its form and the chips of every panel that has them, `ItemFilters.svelte` a described dataset's, on Results and the Atlas, `explore.filters`; `#lib/plain/TableFilters.svelte` a plain table's, on its Rows and its set-up Atlas, `plain.rows.filters`): typed (a column the viewer offers within its bounds, `GET /api/columns`, an operator its type offers, a value, picked from the column's few with their counts, or a range of a number or a date), never SQL, which is the Query panel's; they list rows with no search too (`GET /api/rows?filter=`). What the map lights is `#lib/atlas/lit.svelte.ts`: every row the words and the filters find, asked of the viewer as a set of row ids (`GET /api/atlas/matches`, `viewer.services.matches`, `docs/design/data-path.md` §6.2) that each point is judged by, so a sampled map and points still arriving are right, the footer counting them ("20,412 of 145,175 match"); a search that ranks by closeness (by meaning, or a picture) has no every match, so its results are lit and the footer says that. "Only the matches" hides the rest in place of dimming them, the camera kept (`only=1` in the address and in a saved view), and "Use as filter" makes a filter of the legend's group selected. An answer of the Query panel that holds every column of the items' key offers "Show on map" (`#lib/query/on-map.ts`, `POST .../query/items`): its items are the panels' one selection, in a chip that names the query and removes them, kept by a saved view as the query and in no address; a view its owner applies runs that query, and one opened from a link says "Query not run" until its reader presses Run. The filters narrow a query's items and an entity's too, and a search's are bounded as every other filter is (`workbench.lancekit.scans.judged`, the one place, each service with its slot and deadline), one refused let go of and said once. With "Show pictures" on (`thumbs=1` in the address and in a saved view), the atlas
    draws a point as its own item's picture once the camera is close enough: a chunk's own frame (its thumbnail) where the dataset
    declares frames, a document's thumbnail where a point is a document (`frontend/packages/atlas/src/atlas-thumbs.ts`), one picture per
    screen cell with the count of points it stands for, read through signed media links in bounded batches that a pan
    abandons (`atlas-thumb-loader.ts`), from one capped texture array drawn by a second TypeGPU pipeline
    (`atlas-thumb-layer.ts`); a dataset that offers neither shows the switch disabled with that reason. The address is the view (`#lib/dock/link.ts`): the search, the filters (`where=<column>.<operator>.<value>`, each once), the row opened,
    the graph's entity, a plain table's set-ups and the node its rows list (validated, bounded, and left out
    with a notice when they are not readable, `#lib/plain/setup.ts`), the publishes whose labels are shown (`labels=<publish id>`,
    once each, which says nothing of whose they are), the panels shown and the one maximized are written
    into it and restored from it. The Player's Labels control (`#lib/explore/components/LabelsMenu.svelte`, `labels.svelte.ts`)
    lists the publishes with labels of the dataset and shows at most two at once on whatever item is open, read only and off
    until turned on: on a picture, on a film's frames and a time strip, and in the item's own text, which the Player
    shows for an item that has no media. They are drawn by what the canvas draws its own with (`@workbench/image` and `#lib/labels`: the layer's
    styles, names, tracks, lanes and marked text), the second publish outlined and dashed where the first is filled; the
    one pointed at keeps its class's colour, drawn stronger, since nothing can be done to it (`ShapeLook.pointed`); what a
    label says is a card clear of it and the list at the Player's foot, which the keyboard reaches and which counts what
    such an item can show (`MARKS_OF`). Every outline, the canvas's too, has a thin casing dark or light against its own
    colour (`shapes-casing.wgsl`). A maximized
    Atlas, Graph or Tree fills its panel until it has something to show beside its map: the item of a point picked, the
    rows of a selection, an entity or a topic, each in a pane that closes (`#lib/atlas/MapPanes.svelte`), the map the
    same one throughout and the reader's camera kept. The Atlas's selection has statistics (the package's `Statistics`: its
    clusters, channels and one number beside all the points, each point weighed by the rows it stands for), beside its items there and, docked, in a pane of their own that
    its toolbar opens, each open or closed as the reader left it (`#lib/atlas/selection-pane.svelte.ts`); the map keeps what a gesture picked, and what is selected is of it what the filters find and the legend does not hide, wherever a sampled map's view goes (`AtlasState`, which every count of it reads); a plain table's are of the column it is coloured by, and it offers none where nothing colours it. The old `/datasets/[id]/atlas`, `graph` and `tree` links redirect to the dock with that
    panel in front. The atlas and the graph draw with WebGPU only (`@workbench/gpu`, on TypeGPU), surfaces on the app's one device whose
    canvas and buffers a panel's unmount releases; a browser without it gets their plain refusal and fetches no points.
    Both write their names on the GPU (`frontend/packages/gpu/src/text`, `docs/design/renderer.md` §2.11: a name rasterised whole by the
    browser, none drawn over another), hold one camera and one pointer (`frontend/packages/gpu/src/map-camera.svelte.ts`, eased, at once under reduced motion; `map-pointer.svelte.ts`), take
    their kinds' colours from one checked order (`frontend/packages/gpu/src/categorical.ts`) and carry the image stage's zoom controls
    (`ZoomControls.svelte`). The graph draws a node by its degree with its type's icon and colour (`TypesMet`, `#lib/graph/node-types.ts`: a colour each as it is met, those the description states by their labels first, a known type its own where it is free, none changing while the dataset is open, grey past the seven), an
    edge by its weight, fainter the longer it is, with an arrowhead (a crowd's once zoomed in) and, once zoomed in, its type; what relates most to each other stands together (`graph-groups.ts`); a hovered node lights its neighbours and dims the
    rest, an edge the pointer rests on is read in a card, a node dragged stays where it is put, the legend (`GraphLegend.svelte`) counts the types present on two whole lines at most, those past them one entry with their count, so its counts sum to the footer's, and shows one alone, and the nodes that relate to
    nothing are packed under the connected ones (`force-layout.ts`); it is laid out for the shape of the canvas it opens
    in, and again when the reader asks for a fit once that has changed. The viewer's overview picks the entities that relate
    to each other. The atlas sizes and fades its points by how many share the view, and names its regions
    by the topics its description names (an atlas's `topics`, the broadest first; the finer ones once zoomed in, each where its points crowd, `atlas-regions.ts`), which also colour it, each topic in the hue of its rank and grey only for the points of none, else by its clusters' numbers; points of no group lie under the rest and fainter in a crowd, and what a search or a selection lights stands in front, larger, whatever its group (`litLook`); the order that gives a group its hue is told once, of a sampled map from its sample alone (`Ranks`), so docked and popped out it is the same;
    it opens on all but its strays, at most 2% of its points and said in the footer's note (`atlas-opening.ts`); a drag moves it and with Shift selects; a name pressed, or its row in the legend, is gone to; it goes no farther off than every point in half the view, and 10,000 times closer than its fit. The Tree washes each topic in the atlas's hue of its rank, its
    name in the page's own ink (`#lib/topics/topic-colours.ts`).
    The datasets page (`/datasets`, `#lib/gallery`) is a gallery: under each
    source a card per dataset with a cover (three of its documents' thumbnails where its descriptor declares them, a plain
    table's tables as bars as long as their rows, else its kind drawn; what a cover costs is `docs/design/data-path.md`
    §1.6), its name in words (`datasetName`, `#lib/dataset-label.ts`, its id the tooltip; two of one name are told apart by the namespace above each, `toldApart`, here,
    in the sidebar and in the Ctrl+K palette), its amounts, and an icon for each
    thing it can show; or lines, kept in the browser. It is searched and narrowed by kind and source in the address
    (`?q=`, `kind=`, `source=`, `sort=`), the kind being the list's own fact (`ListedFacts.shown`). Only the viewer's own `unopenable` says a dataset cannot be
    opened: one whose summary was not answered is "not read yet", asked again by its card a few times and on Try again,
    and counted beside the kinds, which stand on what is known. A picture whose bytes did not come is loaded again a few
    times behind what stands in for it (`#lib/picture-tries.svelte.ts`), as its link is asked for again
    (`#lib/api/media-links.svelte.ts`). What publishes wrote (every table of it a labels table by its own metadata, `ListedFacts.published_labels`) stands on a shelf of its own, "Published labels", after the sources. A source not shown in
    full says why on its own shelf with Try again; what is wrong with a dataset is one mark on its card, whose words offer
    who may describe it to do so again (asked of the annotator only once they are open). The annotator's project plane
    is `/projects` (which opens on the open projects, every other stage one press away with its count, `?stage=`, `#lib/projects/project-list.ts`) and `/projects/[project]` (`#lib/projects`, its calls `#lib/api/projects.api.ts`). A project's page is
    three screens, Items, Settings and Publish, chosen from the sidebar's rows of the project (no tab bar) under one header line (`ProjectHeader.svelte`: the project's name and the screen's, its state, the reader's role with what it allows as its tooltip, and what may be done with the project now), the screen and each screen's filters in the address (`?tab=`, `#lib/projects/item-query.ts`). Items is one screen looked at four ways (`ItemsScreen.svelte`, `item-views.ts`; each a `?tab=` with how many items it holds, `include=waiting` of the listing, counted by the lists' own filters, `task_query.waiting_of`): To label (`label`), To review (`review`), Labeled (`browse`) and All (`items`), one the reader can do nothing in not offered; an address naming none opens on what waits for the reader, a review first, decided once. To label and To review are a list or the grid of pictures (`?as=`), To label the grid by default only where a class labels a whole item, else the list, whose Start labeling opens the canvas. All is the data
    manager (`DataManager.svelte`: the annotator filters by state, holder, submitter, reviewer, class, dataset and date,
    sorts and pages a project's items in Postgres, by default in the order they were sent (`sent_at`, then the id, whose first eight digits are the item's place in its send, `sent_id`), `GET /projects/{id}/tasks` with `annotator.state.task_query` over
    columns `schema.sql` generates from each task's document, answering the page, how many match, each state's count and
    each person's part; a column no item of the page fills, and a state no item is in, is left out, a project whose items all stand in one state saying so in words, with no State column; a row opens the item beside the table when pressed, its one visible act is the reader's work on it (Annotate, which claims an item nobody holds and opens it; Review; else View), and the rest are in its menu, Remove last and after a yes; who does the work is the People sheet; the bulk actions fire one gated event per item), which narrowed to the items open to the reader is To label's list too; the grid is the bulk-labeling grid (`LabelGrid.svelte`,
    `label-grid.ts`, `label-run.ts`: the items open to the reader's labeling, `open_to`, or for a reviewer the work
    waiting for them, each with its work, `include=work`, its draft's revision and whole-item tags, each saying whether it
    carries more than its class or is a model's proposal (and then which model, version and score made it, `proposed_by`), from a generated `drafts.work_tags` column; the classes drawn
    as a tag are its labels, digits 1-9, every other class labelled on the canvas; a `role="grid"` keyboard grid, whose keys stay its own when the item in focus leaves it, empties it or is come back to from the canvas, a label
    written to each item through the canvas's own save door on the revision read, claimed first where its `legal_events`
    offer it (and released again when the label is then refused), a few in flight, told as "n of N" with a Stop, each
    refusal named on its item and grouped by reason; a label that would discard another label's text, attributes, links
    or a model's proposal asks once, skipping those by default, and choosing a proposed class keeps the proposal; undo
    and redo are the annotator's own undo of each item's save, `POST /api/annotations/<unit>/revert`, from its
    `draft_history`, while the work is as that save left it, so undo goes back step by step; submit, accept and send back many, per item), Labeled and To review's list open the canvas on
    a pass, `?pass=browse` read-only or `?pass=review` with Accept, Accept with my fixes and Send back on the side panel
    and Shift+A, Shift+F, Shift+R, Page Up/Down stepping the walk the annotator reads around the open item). Settings
    (`PATCH /projects/{id}`, the rules of what may still change said beside each; the form holds only what the reader changed, so a colleague's change shows in it and a save never sends the old value back) and Publish. People are shown by the
    name the annotator kept from their own verified token when they last signed in (the app's `/me` registers it) or
    wrote through one of its doors (`annotator.people`, the `people` beside the principals a read names,
    `PersonName.svelte`), never one a request states; the principal is the tooltip, and someone who never signed in is
    shown by it, said so; a manager grants a role by picking from the named people of the projects they manage in the
    organisation (`members/candidates`), or by a typed principal. A project's
    read answers the reader's `permissions`, and each task's `legal_events` are what THIS reader may fire on it now
    (their role and the identity rules, `machines.caller_events`), the one rule the table, the quick view and the
    canvas's panel offer from; a dataset whose items are its rows (a corpus of texts, no document) is browsed by its rows
    (`GET /api/rows`) and sent from there; a project's short name is what a table's name may hold, refused when the
    project is made and not at its publish; a field a person writes in stops at the longest the annotator takes (`#lib/field-limits.ts`, the one place for the numbers), a name of spaces alone is refused in the form and at the door (`annotator.text.Shown`), and any request whose fields are refused says which and what each may hold in its `detail` (`workbench.refused_fields`), never the value; a dataset's
    search results, its atlas selection and a page of its rows are sent to a project from the footer's action of the panel that lists or selects them, "Send n items to a project" (`#lib/explore/components/send-action.svelte`, disabled with the dataset's `sendGate` reason, a plain table's `UNDESCRIBED`, what to do when nothing is listed, or while the items it counts are still being read), which opens `#lib/explore/components/send-to-project-dialog.svelte` on exactly the items it counts, as one of two forms, an existing project where one can take them, else a new one, and offers sampling's proposal only past ten items; a project it makes is asked for its instructions there too, and a project whose classes cannot mark items of this media (`MARKS_OF`, the same table, stated in both `annotator.projects.ontology` and `@workbench/labeling/shape-types`: a text by words or a whole tag, a recording along its time, a picture drawn on, a film both) is no choice there and is named with why, and the annotator refuses such a send whole, naming every kind of item no class can mark and what would mark it (409, `unmarkable`, judged on the project row the send holds); a change of a project's classes is refused the same way where it would leave such an item, one the classes before could mark, among those nobody has started, which take the new classes (`set_ontology`), a suggestion on one losing a class it can no longer carry and keeping the rest. A task's labeling canvas is `/projects/[project]/tasks/[task]` (`#lib/canvas`: the tools, `@workbench/image/edit`, drawing its annotation layer over the shared image stage; WebGPU only; its annotations, tags and versions at the annotator's `/api/annotations/<unit key>` with `?project=`, `?task=` and `?dataset=`, `#lib/api/annotations.api.ts`, where the door reads the unit against the task's own record (a task's work is its item's first unit, `access.work_unit`) and takes an edit only from the claim's holder or a reviewer of work in review, `annotator.annotations.access`; the rows are the task's draft in the annotator's Postgres, served as Arrow (`annotations.work.wire_table`, the draft's revision as `X-Annotations-Version`) and changed by a save of only what changed, links included, in one transaction under the task's row lock (`AnnotatorStore.change_draft`, 409 on a stale revision of that task, a change that changes nothing writes nothing), a draft held to 10,000 shapes, 10,000 links and 8 MiB whichever door changes it (413 naming the cap), each save kept in a history of the task's last 50 within 8 MiB (`MAX_DRAFT_HISTORY`, `MAX_HISTORY_BYTES`, `draft_history`: each row what undoes its save, a past save rebuilt from the draft by undoing the later ones), of which the History panel lists the latest 20 and reads a past save from; so a consensus item's replicas never share rows; a replica's rows and draft are read only by its own annotator or someone who may review it, `tasks.require_work_readable`, which each task's answer tells its reader as `work_readable`, so the canvas asks for none of an item's work it would be refused and lets go of the rows it held once they are no longer the reader's, unless some are unsaved, and a person who ever held one replica of a group may never claim or be assigned a sibling, `Task.holders`, so a release-and-claim hop cannot reach another annotator's work). A text item (a dataset with no document, sent as `text`) is its row's own text (`text/TextCanvas.svelte`); under a picture or a recording every row with text is a line (`text/TextLane.svelte`); a selection is a span (a `text` row naming its parent and `char_start`/`char_end`, offsets in code points on the wire and in the canvas, `text/codepoints.ts`, saved on the `spans` channel) with the class picker, overlapping spans on lanes, edges dragged or moved with Alt+←/→, and a corrected line (Enter applies it, Ctrl+S applies and saves) re-anchors its spans by a character diff (`span-remap.ts`, jsdiff), dropping a span whose words are all gone; the item's own text is written as a row (`source: dataset`) when the first span is marked in it, and Submit names an unclassed span as it names a region (`validate_against_ontology`). Compare (`compare/ComparePanel.svelte`, `compare/compare.ts`) sets, for someone who may review the item, another replica's work (its task's own draft in the annotator's Postgres) or the model's proposals beside the item's own, pairs them by overlap, draws theirs (a second Arrow layer on the picture, lanes on the time strip, dashed under a text) and takes one in, on the undo stack, the relations and spans of the shape it replaces kept on it. Assist (`AssistPanel.svelte`) lists the models of the deployment's model endpoint (`GET /api/assist/models`, which says assist is unavailable where the deployment names none) and asks one through the annotator's `POST /api/assist/<unit key>?project=&dataset=` (the task's id in the body, the unit one of that task's) with the prompts that model takes (words, a drawn box, clicks); the annotator sends the endpoint the unit's picture (`workbench.media.frames.frame_row`, the frame the canvas draws) by the workbench's model protocol (`annotator.model_endpoint`, `docs/model-protocol.md`) as itself, and an endpoint that is slow or fails is an error the person reads, never an empty answer. Proposals land as `prediction` rows that name their model, its version and its score (a save lacking one is refused), to keep (A) or reject (R), or all at once; an item holding one nobody kept or removed is refused at submit, and at a reviewer's accept, with the count (ADR 0019, `machines.SETTLES_PROPOSALS`), and `POST /api/annotations/<unit key>/proposals` keeps or removes them all as one revision, which the Label grid offers per item from its `work.proposals` count. A drawn region opens the class picker (`ClassPicker.svelte`; the task's ontology classes, never the labels already on the item; digits, type-ahead, Enter, the last class the default; Escape discards a region on a task whose classes are closed; the open picker takes keys wherever the focus is, `controller.pickerKey`); the digits relabel the selection, and a relabelled row lets go of the attributes its new class does not have. How the labels look (what is drawn of every shape and how strongly, which kinds, each class's colour and opacity, which classes are hidden) is the person's own, kept in their browser and never saved with the work (`#lib/canvas/label-look.svelte.ts`; the bar's Display popover and the side panel's Layers), and what is selected is drawn whatever is hidden. How to label is one section (`TaskGuide.svelte`), in the canvas's side panel and under the Label grid's bar: the project's instructions as they are now, and what each class means with a link to an item that shows it, on the canvas as the item captured them and over the grid as the project has them (a class's `meaning` and `example`, a dataset and a key, `LabelClass`; written in the project's labels editor or its YAML, the example by pasting the item's address, `#lib/projects/ClassMeaning.svelte`). Long instructions are their first six lines with Show all, so the classes follow closely. It opens by itself the first time a person labels in the project in that browser, on whichever of the two comes first (`guide-read.ts`), without taking the focus (the project's header, which says the instructions in a line on its other screens, leaves them to it there), and stands closed under its name after that; the class picker says the first line of the meaning under each class. A class may stand under another (`LabelClass.parent`, five levels at the most, in one flat list the annotator keeps in the tree's own order; `group`, a class that only holds others, offered nowhere and refused by name at every door that takes a label): what it does not say it takes from the nearest class above that does (tools, transcription, meaning), its attributes are those of every class above it with its own, a class's own winning by name, and its colour is always its own, set or the palette's at its place (a branch in one colour could not be told apart on a picture), decided once in each language, `annotator.projects.ontology` and `#lib/labels/class-tree.ts`, and a filter by class, a hidden layer, a required class and a relation's end each mean its whole branch. Every list a class is chosen from is one component (`#lib/canvas/ClassList.svelte` on `class-choice.svelte.ts`: a listbox where the classes are flat, a tree where they are not, opened by its arrows, Right and Left, typing finding a class at any level); a tree's first nine choosable classes keep a button and a digit each beside "All classes". Classes are put under one another in the labels editor and the template's rows (`#lib/projects/class-outline.ts`, `ClassRowMenu.svelte`, Tab before a name) or by `parent:` in the YAML; a published row holds its class's path (`label_path`), its table the project's classes (`annotation.classes`), and Explore draws each publish in its own project's colours. The side panel's head (`TaskPanel.svelte`, `task-panel.ts`) says what the person is doing from the task's state, holder and their permissions, offers the transitions its `legal_events` allow (the task door answers them), lists what blocks a submit (`classes.ts`, the same rules as `validate_against_ontology`: every region carries a class once the ontology names any, each attribute a value its type takes, each relation the ends it may have), and carries a reviewer's send-back note to the annotator. The page names the item from its row and dataset declaration (`#lib/item-name.ts`) and names the breadcrumb's project and item (`#lib/shell/crumb-names.svelte.ts`), the ids as tooltips. A recording's or a video's unit opens the whole document on one time line (`temporal/TemporalCanvas.svelte`): the video's frame drawn by the image stage from a hidden `<video>` (each frame the element presents, per `requestVideoFrameCallback`, copied into the picture's own texture, `PictureStage.copyVideoFrame`; the stage never empties the element, which is its holder's), under it ONE time strip (`@workbench/timeline`, drawn by `strip-renderer.ts` on TypeGPU, `docs/design/renderer.md` §5: the waveform one texture of every level, halved from bucket 0, which the shader reads a pixel column at a time on a ladder of bucket widths anchored at the recording's start, so a scroll moves the picture without changing it; speakers, parts, region lanes and each track's lane of keyframes instances the GPU keeps, their times whole units as two 32-bit words from which the view's origin is subtracted before anything is a float; a view writes the axis's uniform and the few instances that stand for what is too narrow to draw, runs of spans under 4 pixels as one block naming its count, which a press zooms to, a lone short span at 1.5 pixels at the least, and a lane's marks past 10,000 in view as how many there are a column; a frame draws of the rows only the stretches its view can show, and a playing frame writes the playhead's uniform alone; the zoom goes on to where one unit of the strip's times, a sample or a frame, is 24 pixels wide (`axis.ts` `shortestSpan`; sooner on a recording of hours, whose columns are counted in 32 bits: three hours of 48 kHz at 4 device pixels a sample), where the canvas's zoom-in says it is the closest zoom, and past 2 pixels a bucket, buckets are drawn as steps, each as wide as its bucket and ending where it does, nothing interpolated; on a recording, under the waveform, its spectrogram's lane, `@workbench/timeline`'s `spectrogram/`: the tiles its view wants, read coarsest first and at most one decoded at once, a tile a busy service refused read again after a wait, held in a bounded set of tile layers (64, 25 MB), the finest held one drawn under each column; its pitch scale named at its left and the time, pitch and level under the pointer read over it; whether it is shown, its contrast and its colour map are the reader's, in the lane's own menu, kept in the browser beside the appearance (`spectrogram/choice.svelte.ts`), and hidden it folds to a strip that offers to show it and its plan is not read), then the shared transport. Every time is a whole number of the media's own units with its time base beside it (`time_start`/`time_end`, `time_base_num`/`time_base_den`; label format 2, `docs/PUBLISHED-LABELS.md` § Time): the base is the item's, which its dataset declares in two int32 columns of its documents table that the descriptor's `document.time_base` names, and which the annotator reads with the item, keeps on the task (`annotator.item_time`), stamps on every timed row (a client sends units alone; another base is a 422 `foreign-time-base`, a time on an item whose dataset declares none a 422 `undeclared-time-base`) and names with the rows it serves (the wire table's `time_base` metadata), so the canvas draws and saves in that one base (`@workbench/timeline/time-base`; a dataset declaring none has its rows shown and no time edited, said on the strip). Regions are `segment` rows in samples (the save's `temporal` channel, the one undo stack); a video's tracks are box rows sharing a `group`, each keyframe on frame `time_start`, interpolated between, absent from an outside keyframe (a box of no area) to the next (`temporal/tracks.ts`). The dataset's player draws the same strip, read-only, and a video's frames through the same image stage. Image
    `.docker/frontend.dockerfile`; released by the chart (`chart/`, `app.*`) at `/`.
    Its design system is `@ui-kit/core`, the design system's public repository, read from source (no build
    step) and pinned by a full commit sha in `frontend/app/package.json` (`github:<owner>/ui#<sha>`; `bun.lock`
    records it, and the image's `bun install --frozen-lockfile` fetches that commit's tarball from GitHub). Its
    `docs/CONSUMING.md` is the contract, `DESIGN.md` the look; components, tokens, themes and THE Storybook live and are
    changed there, never here. Upgrading is bumping the sha and `bun --cwd=frontend install`, after reading the commits in
    between. The app owns the one copy of each peer (`svelte`, `bits-ui` with the workspace's patch, `frontend/patches/README.md` saying what each patch changes and why, `tailwindcss`,
    `vite`, `gsap`). `app.css` imports `@ui-kit/core/styles.css` (fonts self-hosted from the app's own origin,
    `tw-animate-css`, the themes and tokens, and the package's `@source`) and the dock's theme
    `@ui-kit/core/styles/horizon-layout.css` after horizon-layout's own sheet, both under `layer(base)`; what stays in
    `app.css` is the app's own: the search-match `--highlight`, the popover surface rule, `cut-lines` and `over-canvas`,
    and that a scrolling box holds what is placed in it. Colour is the person's: a
    shipped theme (`data-theme` on `<html>`) or an accent of their own corrected for WCAG AA, picked in the account menu.
    Where the choice is kept and what a first visit gets are named once, `#lib/appearance-options.ts` (key
    `workbench-appearance`, the `ink` theme, dark), passed to the library's Vite plugin `uiKit` (`@ui-kit/core/vite`, `vite.config.ts`),
    which emits `/appearance-boot.js` that `app.html` loads before the first paint (same-origin, so the CSP needs no
    hash), and to `appearance.start()` in the root layout; every canvas redraws on `appearance.resolved`. The theme CSS
    needs relative colour syntax (`oklch(from …)`): Chromium 119, Firefox 128, Safari 16.4 at least. What the library
    leaves to its apps is the app's own code: its shell (`#lib/shell`; the sidebar it is given is built by `#lib/nav.ts` from the address and what the open page tells it, and is navigation only: three places, `#lib/nav-names.ts`, Home (`/`, `#lib/home/Home.svelte`: where a person lands after signing in, the items to label and to review in each of their projects, each count opening that list, the publishes running or failed of those they may publish, all from the annotator's one read `GET /waiting`, and where they were last in this browser; an annotator that does not answer costs it the counts alone), Data and Work, whose pages keep the names Datasets and Projects; under them, in Data and in Work, a switcher of the dataset or project open (`#lib/shell/switcher.svelte`, the design system's combobox), which offers the ones opened lately in this browser, kept under the rail's per-person key (`#lib/shell/recents.ts`), and links to the whole list; then the open dataset's panels under two headings, All items and Tables (`#lib/dock/dock-rail.svelte.ts`, each with its icon, `#lib/dock/panel-icons.ts`, a row bringing its panel in front with the focus) or the open project's three screens; a dataset's description is the Schema panel's, sending to a project in a panel's footer, its saved views in the header's view picker; each row's tooltip says what it is for; the rail is named on a dataset's page from 1440 px of window and icons under that, icons on an item's canvas, named elsewhere, until the reader's own choice, kept per kind of page (`railKind`, `#lib/nav.ts`) and read before the first paint, `sidebar-memory.ts`), its command palette (Ctrl+K or the header's "Go to…", `#lib/shell/command-palette.svelte`: the open object's panels or screens, the recent places, and every dataset and project by name once something is typed, read when it first opens and never before; and what the open page offers to do now, each part of the page handing over its own, `#lib/shell/page-actions.svelte.ts`, one that cannot be done now disabled with why), its one sheet of keyboard shortcuts (`?` anywhere but a field, a menu or a dialog, in a popped-out panel's window too, as is Ctrl+K, each opening there (`#lib/shell/popouts.svelte.ts`), the account menu, the palette's foot and every panel's Help, `#lib/shell/shortcut-sheet.svelte`: a surface declares its keys once, as a table (`#lib/canvas/canvas-keys.ts`, `temporal/time-keys.ts`, `#lib/projects/grid-keys.ts`, `#lib/explore/dataset-keys.ts`, the image stage's `STAGE_KEYS` of `@workbench/image`, the time strip's `STRIP_KEYS` of `@workbench/timeline`), its handler asks `pressed` of that table's entries and it offers the table while it is mounted, `@workbench/keys` and `#lib/shell/shortcuts.svelte.ts`, so what is listed is what the keys do; a new key goes into its table, never into a handler alone), its toasts (the design system's `Toaster` in the root layout: what an act did on these pages is said once there, `told`, while a refusal stays inline until it is dismissed, and the Label grid keeps its own line of outcomes, with Undo beside it), its status bar (one line at the foot of a page that has something to say of where it stands, a region named Status read out politely, `#lib/shell/status-bar.svelte.ts` and `status-segment.svelte`, which the open page fills as it fills the header's part, with a snippet and the plain values it is drawn from, never the page's own state, `#lib/shell/shown.svelte.ts`; a page that says nothing has none: on a dataset page that it is not described yet, or that its description could not be used, with "Describe" (or "Describe again") for who may describe it, which opens the Schema panel's editor, and the detail leading with why for who may not, said only while no Schema panel in front says it in its footer, and nothing of a described dataset (`undescribed`, `#lib/dock/status.ts`; `#lib/describe/DescriptionStatus.svelte`); its tables and when they were last written, their popover saying that the page stays as it is until Refresh: every read the page's panels make of its dataset names the versions its facts opened it at (`at=<table>@<version>@<commit time>`, since a table made again under its name counts its versions from 1 again, `#lib/api/reading.ts`, `workbench.lancekit.read_at`; a plain table's rows and views `version=`), so a write changes no panel until Refresh (only while the page is shown: a project's canvas opened from it reads at the latest, and the descriptor and signed media links are held per the versions they were read at), and a read of a version cleanup removed, or of a table dropped or made again, is refused 410 by name, said once in each panel that met it with the page's one Refresh in place of Try again (`#lib/dock/VersionGoneNote.svelte`, the whole page's when the descriptor itself is refused so) and in the bar, of that dataset alone (`#lib/api/version-gone.svelte.ts`); and a newer version with Refresh, `#lib/dock/DatasetStatus.svelte`: the page's facts are the versions the reader's open of the dataset holds, which asks the catalog nothing, and it asks `GET /api/datasets/{id}/versions` five seconds after it opens, every two minutes while it is shown and when the reader comes back to it, `#lib/dock/newer-versions.svelte.ts` (two catalog calls a table on a lakehouse, eight tables asked at once, `one_read.TABLES_AT_ONCE`; the Tables and versions popover's "Check for newer versions" asks it at once, saying so while it does and then what it came to, and moves nothing; a check is no read, so it keeps no session of the reader's, and where it answers that the viewer holds the dataset no more a return to the page reads its facts once instead, `docs/design/data-path.md` §6), and Refresh reads the facts (and a described dataset's descriptor) again at the latest versions, asked for by `?latest=true`, as is every later read of them in that page life (so another replica's older open never takes the page back), which mounts the dock afresh on them, so every panel moves together, the graph and the results included (`#lib/api/reading.ts`), a plain table keeping the reader's page, sort, search and open row, a row in a table without stable row ids let go once the table was written again, since its id names it no more, and said (only on the Refresh, which says so: a dataset opened again from its link opens afresh), and a Refresh that fails says why; a table's row in that popover, or its version on its Schema card (`#lib/dock/VersionButton.svelte`), opens the table's history (`#lib/dock/TableHistory.svelte`, `GET /api/datasets/{id}/history`, `viewer.services.history`: versions newest first with what each did, its rows and its tags, and who wrote it from the lakehouse's own commit log, asked as the person, any other source saying it keeps no such record; read only), one of which opens the dataset as it was then: `?asof=<table>@<version>@<commit time>` or `<table>@<tag>` in the address, every other table at the version of that moment, the bar saying the moment and "Back to the latest" in place of any newer-version notice, and one gone said by name with the way to the latest (`#lib/dock/as-of.ts`, `docs/design/data-path.md` §6); on a project's pages its live updates (its state is the header's), and on a task's canvas the project's state too and, first, where its work stands (unsaved, saving, saved, or autosave paused and why, an error in the destructive colour with a mark) and its last outcome, a load that failed included, the picture keeping only a plain count of its annotations in its corner) and `Subject` (`#lib/identity`, a principal shown
    shortened with the full value as its tooltip).
    The supported browsers are current Chrome and Edge on a machine with a GPU (ADR 0018). A browser that cannot run
    the app is shown one plain page instead (`#lib/browser-support.ts`): `/browser-check.js` (built from
    `#lib/browser-check.ts` by `vite.config.ts`, loaded by `app.html` after the appearance boot script) stops the
    document's loading where relative colour syntax or `navigator.gpu` is missing, and the `init` hook
    (`src/hooks.client.ts`) waits up to `ADAPTER_WAIT_MS` for the GPU adapter, through the probe every canvas reads, and
    shows the page when none comes; an answer later than that starts the app, and each canvas refuses plainly. A file of the app's own
    that does not come is asked for again (`#lib/again.ts`: after 0.5, 1.5 and 3.5 s, or until SvelteKit says another
    release is served), every `import()` through Vite's preload helper (`importsAgain`, `vite.config.ts`) and what the document
    names by `/browser-check.js` (`#lib/load-watch.ts`); past that the page of `app.html`, SvelteKit's error page or the panel
    says so and offers Try again, and nothing loads the document again by itself but SvelteKit's own navigation to a page
    of a newer release. A page is shown once what it reads has answered: past a second the page before it says what is
    being opened (`#lib/shell/Opening.svelte`), and the first one's own document (`app.html`) or the sign-in's way back does. Who the reader is (`/me`) holds a page up for a second and a half at the most
    (`#lib/shell/who.svelte.ts`), so an annotator that does not answer costs its own pages alone. The
    browser suite runs the app in Chromium with its software adapter (`chromium`, `webgpu`), and the page in Chromium
    without an adapter (`no-webgpu`) and in Firefox (`firefox`), `e2e/unsupported.spec.ts`.
  - `frontend/packages/*`: the app's libraries, `@workbench/*`: `config`, `explorer-api`, `labeling`, and seven for any app, over Lance or not, which name no service, call no `fetch` but for an address their app gave them and hold nothing of the app (`frontend/.oxlintrc.json` holds it): `arrow` (the page's store of Arrow answers, the one decoder, and the chunk reader), `gpu` (the WebGPU core and what several canvases share), `keys` (the keys a page is worked by, as tables), `atlas` (the map, its state one a map, `AtlasState`), `graph` (the graph and the reader's steps on it, its state one a graph, `GraphState`) and `image` (a picture or a film's frames with labels over it, those of one picture an `ImageLabels`; what draws and changes a shape is `@workbench/image/edit`, its parts put together for an app in `EditableImage`, which the rest imports nothing of, so an app that only shows builds none of it) and `timeline` (a recording's or a video's time line: the strip with its waveform, spectrogram and rows, the transport, and `Playback`, one media element's state and how its playhead moves; put together for an app in `Timeline`; what draws and changes a mark is `@workbench/timeline/edit`, and a film decoded frame by frame, its picture on `@workbench/image`, `@workbench/timeline/film`, neither of which the rest imports; tracks, saving and undo are the canvas's own); each canvas's README is its contract.
- `.docker/<stem>.dockerfile`: one per deployable (`media` = viewer + search, `derive`, `annotator`, `frontend` = the
  app, `demo` = the demo's seeder and loader Jobs),
  built from the repository root against the root `uv.lock`.
- `.dagger/`: the Dagger module (`image`, `lint`, `test`, `frontend-check`, `app-end-to-end`, `fga-test`, `alert-rules`).
- `chart/`: the workbench's release (the annotator, the viewer and search from the `media` image, the app and
  the model writer), every object named from the release; the annotator's PostgreSQL is the platform's, given by
  address (`state`, ADR 0036); it reads the `sources` its values
  declare (`<release>-sources`, validated at render): a Sjöbod lakehouse by reference, any other source by URI or on a
  claim (at a `path` on it), so it runs with no Sjöbod at all. Development only, `demo` renders the claim and the Job
  (the demo image, which carries the seeder) that fills it once for the demo source.
- `deploy/`: the development estate's overlay (`values-dev.yaml`), the clients it supplies to Sjöbod's dev Dex
  (`dex-client.yaml`), the export bucket and policy it asks of Sjöbod's dev release (`lakehouse-client.yaml`), the tenant
  it asks of the dev estate's lakehouse (`lakehouse-tenant.yaml`, applied by the estate's administrator, never by the
  workbench's release), `fixtures/postgres`, the development PostgreSQL standing in for a platform's (the annotator's state and OpenFGA's tuples, a database each), `fixtures/openfga`, the workbench's own development OpenFGA, and `fixtures/model-stand-in`, a stand-in model endpoint that speaks the model protocol and holds no model (the annotator's image run as `python -m annotator.model_endpoint.stand_in`; `make local` runs the same on port 8706). `docs/DEPLOY.md` says how a
  release is installed on the development cluster (`make deploy-dev`) and on a platform.
- `tests/ray_model.py`: a Ray Serve deployment that speaks the model protocol with fixed answers and checks the caller's
  token as a cluster's deployment must (Serve checks none), which the annotator's endpoint tests start a Ray for
  (`ray[serve]` is a dev dependency, in no image; the root `conftest.py` sets `RAY_ENABLE_UV_RUN_RUNTIME_ENV=0` before
  Ray is imported, without which a Ray started under `uv run` never starts a worker).
- `docs/model-protocol.md` and `docs/model-protocol-openapi.json`: the protocol the workbench calls a model endpoint by, published (`make model-protocol` writes the second from the stand-in, and a test holds them equal).
- `docs/sjobod/`: Sjöbod's published contract, vendored (`PROVENANCE.md` says from which sha, how it is checked against the lakehouse as it runs and how to refresh it), and `used-doors.json`, the doors and terms the workbench uses, which the suite's stand-in lakehouses hold every request to (`tests/sjobod_doors.py`).
- `GLOSSARY.md` (the glossary), `docs/adr/` (the decisions) and `docs/agents/` (how the workflow's skills use this
  repository): see § Agent skills.
- `scripts/`: what a make target, a hook, Dagger or an image runs, and no code a service imports. The local stack
  (`local-stack.sh`, `local_secret_store.py`, `postgres-server.sh`, `dagger.sh`, `claude_bootstrap.py`); the demo data
  (`seed_demo_corpus.py`, `load_demo_lakehouse.py`, `demo_recordings/`, both in the demo image); the checks
  (`agent_check.sh`, `chart-refusals.sh` and what it calls, `fixture-policies.sh`, `forbidden_names.py`,
  `mounted_credentials.py`, `sjobod_contract.py`, `test_delta.py`, `dev_live_suite.py`); what tests and examples are made
  from (`test_films.py`, `record_derived_answers.py`, `make_timeline_example.py`); the readings
  (`readings/`, what `docs/PERFORMANCE.md` is measured with); the development OpenFGA's issuer mirror
  (`issuer_mirror.py`, in the media image); and two for a person's own use: `read_published.py`, and
  `coco_to_annotations.py`, which turns COCO labels into what `POST /tasks/{id}/import` takes. A script nothing runs or
  names is deleted.

Workspace membership is globbed: `[tool.uv.workspace] members = ["packages/*", "services/*"]` and
`frontend/package.json` `workspaces = ["app", "packages/*", "examples/*"]`. A new Python member must ship a
`pyproject.toml` (uv refuses the workspace otherwise); a new JS package must ship a `package.json` (bun silently skips
it otherwise). Add a new Python import name to ruff's `known-first-party` in the same change.

## Git

- Commit messages are Conventional Commits (the commit-msg hook checks it) and carry no `Co-Authored-By: Claude` line
  (the hook refuses it).
- A commit names each row it carries with `Refs #n`, never `Closes`, `Fixes` or `Resolves`, which would close the
  issue on push.
- A commit whose staged diff changes a test file carries one line `Tests: Python <n>, vitest <n>, Playwright <n>`
  (each `0`, `+N` or `-N`, in that order, anything after it free), and the commit-msg hook (`scripts/test_delta.py`)
  refuses it unless each number is the suite's tests in the staged files less those the same paths held in the parent
  (HEAD's parent for an amend): Python as pytest collects each changed `tests/**/test_*.py` (every parametrized case
  one test), vitest by the `it(`/`test(` calls with a literal title in each changed `frontend/**/*.test.ts` (an
  `.each` one test), Playwright by the `test(` calls with a literal title in each changed `frontend/app/e2e/*.spec.ts`
  (not `describe`, a hook, `step` or a runtime `test.skip(condition)`); a declaration in a loop is one. A commit
  touching no test file may leave the line out, or state all zeros.

## Agent skills

### Issue tracker

GitHub Issues on this repository, one issue per row, titled `WB-1NN: …` (from `WB-101`; `WB-A` to `WB-E`
and `WB-1` to `WB-11` are the ids already taken), ordered by one pinned map issue (label `map`). See
`docs/agents/issue-tracker.md`.

### Workflow (the `agent-skills` plugin)

**Before any work, take the skill that fits it** (`using-agent-skills` is the index; `docs/agents/workflow.md` § Which skill
says which go with which kind of change) and follow its steps, its verification included. That holds for a small fix and
for every builder and reviewer an agent starts, whose brief names the skills to read. The skills for one tool or language
(`writing-python`, `fastapi`, `testing-python`, `svelte-core-bestpractices`, `playwright-cli` and the rest) are read
beside them, and on their own ground outrank them.

Work moves from idea to shipped along one path, each step by its skill of `agent-skills` (`agent-skills:<name>`), and every
step holds its output to the four facts in § Engineering principles, GitOps first.

1. **Define**: `interview-me` finds what the owner wants (`idea-refine` where there is only a rough idea), then
   `spec-driven-development` writes the spec, as an issue. `documentation-and-adrs` records a decision in `docs/adr/` and a
   settled term in `GLOSSARY.md`.
2. **Plan**: `planning-and-task-breakdown` splits the spec into rows, each a sub-issue of it with native blocking edges,
   placed in the map.
3. **Build**: a row is built by `incremental-implementation` and `test-driven-development`, the failing test first at the
   agreed seam, with the type checker and single test files as it goes and the full suite once.
4. **Review**: `code-review-and-quality`, by two reviewers in parallel, one for standards and security and one for the spec
   and usability, each reporting by `docs/agents/review.md`; every finding in the row's own code is fixed.
5. **Ship**: the gates, one commit, a push, a deploy and a live read-back.

A hard bug goes through `debugging-and-error-recovery`, to a red test first. A row nobody on the team wrote, and every
defect a live walk finds, is triaged by `docs/agents/triage-labels.md`.

**Where a skill and this file differ, this file holds** (`docs/agents/workflow.md` lists each difference): specs and tasks
are GitHub issues, never `SPEC.md` or `tasks/`; the browser is driven with `playwright-cli`; tests follow the testing
skills named in § Engineering principles; a row is one commit on `main`, never a branch or a pull request.

**Who works a row** (owner, 2026-11-20): the agent works rows without being asked for each, by the rules in
`docs/agents/issue-tracker.md`. Interviewing, a spec, a plan and triage are the owner's to start.

**Every row, whoever works it, follows the collaboration rules in `docs/agents/issue-tracker.md`:**

- **Claim first.** `gh issue edit <n> --add-assignee @me` is the first write, before a branch or a test.
- **No unnamed sub-steps inside an umbrella issue.** A piece of work is a row, or it waits for one. A spec's or a
  parent's comments record decisions and landed rows, never a backlog.
- **Coherent rows ship together, straight to `main`**, with no pull request: one review round, one commit naming each
  row with `Refs #n`, the gates once, one push, one deploy, a read-back proving each row's closes-when.
- **A row closes by hand** once its fix is deployed to the dev cluster and read back live, with a comment naming the
  workbench release's helm revision.

**Run the define and plan skills from this repository**: they write `GLOSSARY.md`, ADRs and issues relative to the session's
working directory, and a session opened in Sjöbod's checkout writes them into Sjöbod.

### Triage labels

The five default roles (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`) and the
categories `bug` and `enhancement`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: root `GLOSSARY.md` plus `docs/adr/`. There is one glossary. See `docs/agents/domain.md`.
