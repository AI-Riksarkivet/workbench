# 0040. A project's changes are told over a stream the browser reads with its own token (2026-12-04)

**Status:** accepted; builds ADR 0012 in the scope ADR 0025 set, and carries out ADR 0021's last deletion. Source: #21
(WB-109). The owner settled its two product points on 2026-12-04 (§ Settled with the owner). Amended by ADR 0054: changes
are told in rounds, a renewed lease is told as one, a task's frame says its state and holder, and a page reads the items a
change names rather than its list.

## Context

ADR 0012 says what other people change in a project appears as it happens, and left the way to the row that builds
it, held to the four facts. The annotator runs as several replicas behind the platform's Gateway, keeps its state in
the platform's PostgreSQL, and verifies the person on every request; the app is a browser-only single-page app whose
tokens live in memory.

## Decision

Each choice names the fact it meets.

- **The writing transaction announces the change, and PostgreSQL carries it to every replica** (cloud native: fan-out
  across replicas on a platform service the annotator already names; no broker is added). Every write of a task's
  record, of its draft, or of which items a project holds calls `pg_notify('annotator_live', …)` in its own
  transaction (`annotator.state.store`), so the announcement is delivered at commit and never for a write that rolled
  back. Each replica holds one listening session of its own, outside its pool, logged in as every connection is (a
  login the secret store issues) and replaced at half a connection's lifetime (zero trust: no long-lived credential).
  The next session listens before the one it replaces closes, and the replaced one is read half a second longer, so a
  planned replacement loses nothing and no stream is told anything of it. A session that is LOST ends every stream on
  that replica (`unavailable`) and refuses new ones (503) until one hears the channel again; the app reads everything
  again when its next stream opens.
- **A task is announced only when its stored record changed** (zero trust). The task's write is conditional on the row
  differing, and announces only a row it touched. A reviewer's edit of work in review leaves the task's record as it
  was, so a fellow annotator, who may not read that work, is told nothing of it, neither as a draft nor as a task. A
  save into a CLAIM renews the claim's lease, which is part of the record: it is announced as a change of the task to
  everyone who may view the project. That discloses nothing new, since the lease is in the answer of the task's own
  read and of the project's listing, which the same people may poll.
- **An announcement carries ids and is never believed** (zero trust). The payload is a kind, a project id and a task
  id. Any role of the database may NOTIFY the channel, so a replica parses it strictly and passes on nothing it says:
  the task it names and its draft's revision are read from their rows, and the project is the task record's, not the
  payload's. An `items` announcement names no row, so the project it names is all there is to go by; a forged one can
  only make the people who may view that project read its list again, at the list's own door.
- **The browser reads the stream with `fetch`, under the door every read passes** (zero trust).
  `GET /projects/{id}/live` answers server-sent events. The app reads it with `fetch`, not `EventSource`, so the
  request carries the person's token and its DPoP proof in its headers; nothing of the session rides a URL or a
  cookie. The door verifies the token and `can_view` on the project before it opens anything.
- **Every event is judged for its receiver when it is sent, by the rule the doors read by** (zero trust). Each batch
  asks `can_view` on the project again, so a revoked role ends the stream (`forbidden`). A change of a task's draft is
  told only to someone `tasks.may_read_work` admits, the function the work's own doors call: a consensus replica's
  work is not told to another replica's annotator. A check that cannot be answered ends the stream; nothing is sent
  on a guess.
- **An event says what changed, never the change** (zero trust). `change` names `task`, `draft` (with its revision) or
  `items`; `resync` says to read everything again. The app then reads at the doors it always read at.
- **A stream never outlives its token** (zero trust). It ends at the sooner of the token's expiry and
  `ANNOTATOR_LIVE_STREAM_SECONDS` (300), and the app opens the next one on the token the session holds by then, through
  the whole door again. A stream that will end for its age says so ten seconds ahead (`renew`): the app opens the next
  one while this one still tells it everything and takes it over once it is open, so nothing is missed between the two
  and nothing is read again. A stream that ends with its token is not announced ahead (the next stream of a token about
  to end would end with it), so the app reads everything again when the next one opens.
- **Everything is bounded, and the bounds are the chart's values** (GitOps: `live.*` renders `ANNOTATOR_LIVE_*`; cloud
  native). A replica holds at most 500 streams (503 past it) and 8 of one person's (429); a quiet stream sends a
  heartbeat whenever nothing left it for 15 s; a stream with 256 changes waiting, or whose browser takes no frame for
  10 s, is dropped; a draining replica ends every stream at once, so the app's drain waits for none. Changes that pile
  up while a stream's own receiver is being judged are not its browser's doing: they become one `resync`, and a
  judgement that takes more than 10 s ends the stream (`unavailable`). Each project with a stream open on a replica has
  its own queue of at most 1024 announcements and its own reader of the tasks they name, so one slow read holds back
  that project's streams and no other's; a queue that fills becomes one `resync`.
- **Dataset pages stay "refresh to see new data"** (lakehouse-idiomatic: the workbench consumes no lakehouse event,
  ADR 0025).

### In the app

- One stream per project and tab, shared by the project's page and an open item (`#lib/api/live.svelte.ts`).
- The project's screens (Items, Label, Review and their counts) read again on a change. A burst is read once, when it
  has paused for 250 ms and at the latest a second after it began, on the item's page too. A save of an item's work
  reads the open screen's items alone, not the project, its people or anyone's part in it.
- **A read made because of a change never takes away what the page shows.** One that reaches no answer (no response,
  a 5xx, a 429) leaves the page as it last read it, the canvas and its unsaved edits included, and the page says it
  could not be read again. A refusal that is about the reader (401, 403, 404) is shown as any read's is.
- The canvas: another person's save of the open item is read when the canvas holds no unsaved edit. **With unsaved
  edits nothing is read over them**: autosave pauses and the canvas says the item changed. Save is then refused as
  stale by the door's existing answer (409 on a stale revision, which now names where the work stands,
  `current_version`, so the canvas tells it from every other 409 and says those as they are); the canvas reads the
  changed item and puts the unsaved edits on it by annotation id, still unsaved, for the person to check and save. An
  edit the changed item already holds has landed and is not sent again: a save whose answer was lost did commit, and
  its shapes are found on the item rather than drawn twice. Relations drawn or removed are made on the links read. What
  has nothing to land on is counted and said: edits of a shape the other save removed, and a relation to one.
- **Unsaved edits on an item that stops taking edits** (someone else holds it now) stay on screen; the canvas says at
  once that they cannot be saved, and leaving is stopped once to say what it discards.
- A stream that ends without a `renew` is opened again at once. When that attempt fails the page says live updates
  have stopped, reads again when the reader comes back to the window, and tries again after 1 s doubling to 30 s,
  jittered. A stream that does not open within 15 s, or is silent for 2.5 heartbeats, is taken as broken. Every stream
  opened after a gap reads everything again; on the canvas that replaces the rows only when their version moved, and
  the selected shape stays selected while the rows still hold it.
- A project the door refuses the reader (403, or 404, its one answer to a project it does not show) shows no notice of
  a lost feed: the page's own reads say what the reader may not see. The app asks again every minute, so a role granted
  later, or a 404 that had another cause, brings the feed back without a reload.

### Deleted

`frontend/annotator`, and `@workbench/engine` and `@workbench/api`, which only it used (ADR 0021).

## Bounded, said plainly

- **Not pushed:** a lease that lapses (it is computed on read; no write happens), a project's own record (settings,
  state, publish progress), judgements and sampling scores. The project's page still reads these on the reader's
  return to the window and by Refresh.
- **The per-person bound is per replica**, not per deployment.
- **A browser on HTTP/1.1 holds six connections to an origin.** One stream per project and tab keeps a person with
  several tabs under it; a Gateway that serves HTTP/2 lifts it.
- **The listening session needs a session connection.** A pooler in transaction mode between the annotator and
  PostgreSQL delivers it nothing; the replica then refuses streams (503) and the app falls back to reading on focus.
- **The Gateway's idle timeout for a stream must exceed the heartbeat** (15 s). The chart's routes name no timeout.
- **A tab that is not in front is the browser's to schedule.** Measured 2026-12-04 on Chromium, the page behind
  another applied a change 0.3 s after the write.
- **A change committed while a listening session is being replaced can be told twice** (it reaches both sessions for
  half a second). A browser told twice reads twice.
- **A stream held by more than `per-person` tabs cannot overlap its successor** (the next one is refused, 429): it ends
  for its age and the app reads again when the next opens, as after any gap.
- **No idempotency key rides a save.** The annotations door takes none; a save whose answer was lost is recognised by
  its shapes' ids on the item when the next save is refused as stale.

## Settled with the owner

The owner answered through the question tool on 2026-12-04.

1. **A stale Save keeps the edits** ("Keep edits, re-save"). A manual Save refused as stale reads the changed item and
   puts the unsaved edits back by id, unsaved, for a second Save. An edit of a shape the other save removed has
   nothing to land on and is dropped with that shape, counted and said, as is a relation drawn to one. No
   side-by-side review of both versions is built.
2. **A person's own write is told to their own stream too**, so their page reads once more than it needs. Telling
   who wrote would let the app skip it, at the cost of a principal in every event; the extra read is the cheaper
   side, so it stays.
3. **Unsaved edits on an item that stopped taking edits are shown, not rescued** ("Warn only"). They stay on screen,
   the person is told at once they cannot be saved, and the first navigation away is stopped once to say so; they
   are kept nowhere else.

## Consequences

- The annotator opens one more database connection per replica.
- A notifier outside the annotator could listen to the same channel; it would learn ids only.
