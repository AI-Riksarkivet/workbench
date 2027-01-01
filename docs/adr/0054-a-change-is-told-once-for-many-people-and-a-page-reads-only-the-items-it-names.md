# 0054. A change is told once for many people, and a page reads only the items it names (2027-01-01)

**Status:** accepted; amends ADR 0040. Source: #174 (WB-252). What it costs, before and after, is
`docs/PERFORMANCE.md` § Live updates with many people.

## Context

With a hundred people in one project, a save waited many times longer with live updates on than off. Four things made it
so, each found by turning the others off: every change was read and judged for every receiver alone; every open page read
its whole list again on every change; each save of an item announced its claim's renewed lease as a change of the item,
so the two above happened at every save of everybody; and each of those reads carried the project's classes once an item
(ADR 0055).

## Decision

- **Changes are told in rounds.** The first change in a quiet project is told at once; the next round starts no sooner
  than half a second later and takes every change announced until then. The tasks they name are one read for all streams.
- **Each receiver is judged when it is told, and the questions travel together** (zero trust). A round wakes every stream
  of the project at once, each asks `can_view` for its own person, and the questions asked within the same moment go to
  the authorization store together, 50 in a request, at its strongest consistency, and are answered each for itself
  (`Authorizer.check_together`). **No answer is kept**: the next round asks again, so a role taken away ends the stream at
  the next change as it did. A question the store could not answer ends that stream alone.
- **A renewed lease is told as what it is.** A save that only renews its claim's lease announces `lease`, and the frame
  says `renewed` with the new expiry. The page shows that expiry and reads nothing.
- **A frame of a task's record says the state it is in and who holds it.** ADR 0040 had an event name what changed and
  never the change; these two are the exception, since an open list needs them to know whether the change concerns it.
  Both are in the project's listing, which everyone told of the frame may read. Labels, text and notes are in no frame.
- **A page reads the items a change names, never its list again.** `GET /projects/{id}/tasks` takes `task`, repeated, at
  most 200, beside the page's own filters: it answers which of them belong on the page, and the page's rows are changed
  by that (`#lib/projects/live-list.ts`). Its numbers are of the named items alone, so it costs what they do, whatever the
  project holds. After each answer the page rests ten times as long as it took, at most 5 s, and then asks for all it was
  told meanwhile, so many open pages take what the annotator has to spare and not what a save waits for. An item that is
  not listed joins the page only where the page holds its whole list and has room, so no item of another page is ever shown
  on this one; a change of any other unlisted item asks for nothing by name.
  What the page counts of the whole project (its state, how many items each view holds, each person's part) is
  read at the first change and then seldom: a hundred times what the last count took, never under 2 s nor over 15 s, so
  a page costs the annotator at most about a hundredth of its time. A list longer than its page is read whole for its
  length and order about 15 s after a change that may have moved them, and so is a page that shows how many items are in
  each state, since a change does not say which state an item came from.
- **The whole is read again** when a stream opens after a gap, on `resync` and on `items`, which a project
  that is opened, closed or published announces too, since what may be done with its items changes with it.

## Considered and not taken

- **Keeping a person's `can_view` for some seconds.** It would save the batches, and a person whose role was taken away
  would go on hearing for as long. The questions cost one request a round for every 50 people; the rule stays whole.
- **Telling only the people a change concerns.** Which page a person has open, with which filter, is the browser's to
  know; telling the server would make it keep each page's filters. The browser drops what does not concern it instead,
  which costs a frame of about a hundred bytes.
- **Not announcing a renewed lease at all.** An open list shows when a claim lapses, and would show a time that passed
  long ago beside an item somebody is saving.
- **A message broker.** PostgreSQL carries the announcements, and was never what was waited for.

## Consequences

- A change in a busy project reaches a page up to half a second later than it did.
- A page's counts may be 2 to 15 s behind while others work; its rows are not. Home, which follows no project's
  changes, counts what waits when it is opened and when the reader comes back to it.
- An item that changes so that it belongs on an earlier or later page leaves the page that held it, and joins the one it
  belongs on when that is next read whole; the order across pages is right again at the next whole read.
