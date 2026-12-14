# 0047. Undo reaches saved edits, and the canvas saves itself after quiet and on leaving (2026-12-13)

**Status:** accepted; amends 0031. Source: the rows #101 (undo reaches saved edits) and #115 (autosave), and the
owner's decisions of 2026-12-13 on them.

## Context

The labeling canvas kept its undo stack only until a save: a save read the rows again and the stack was emptied, so a
person who saved (or whose canvas saved for them) could not take back what they had just done. Saving was the person's
to press, and edits left on a canvas that was closed or left were lost or kept only by the browser's prompt.

Making undo outlive a save raises three questions: what an undo of a saved step sends, what happens when another person
changed the same shape since, and what the annotator makes of a shape a person brings back. Making the canvas save by
itself raises when it saves, and what it does when a save it made alone is refused.

## Decision

- **Undo reaches saved edits.** A step names its rows by annotation id and holds the values on both sides of it
  (`#lib/canvas/undo-ops.ts`), never a row index, so it means the same change after a save renumbers the rows. Undoing a
  saved step puts its other side on the canvas, and the next save sends it through the same save door as any edit: the
  inverse change, built on the revision the canvas read. A shape a saved step removed is drawn again under its own id
  (the annotator takes a new shape of an id its work does not hold), its relations with it where both their shapes are
  there. The annotator keeps what the shape was first given (when it was drawn, and an import's `difficult` flag) from
  the work's kept history; the person who brings it back is its reviewer.
- **An undo is refused plainly when another person changed the row since.** Before a step is undone or redone the canvas
  checks that the item reads what the step left (`expectations`): each field, place, time and span as the step left it,
  and a shape it takes away read whole, compared as the annotator keeps it (attributes in the annotator's own spelling,
  `canonicalMetadata`). Where it does not, the step is dropped and the canvas says so; nothing of the other person's
  change is overwritten. A step that would take away a saved shape's time, or pass what one save takes, is refused and
  said the same way.
- **The canvas saves after 30 s of quiet, and at once on leaving.** Every edit restarts the wait
  (`canvas.autosaveIdleSeconds`). Leaving the item, letting it go or moving it on saves first, and a save that fails
  keeps the person on it. The tab hidden saves at once as a request that outlives the page, and a page closing sends
  what is still unsaved from its `pagehide`, with credentials signed ahead so it leaves before the page is gone. An
  autosave that is refused as stale pauses and leaves the edits on screen for the person to resolve; it never reads over
  them.
- **A proposal a person removed is not a new arrival.** A model's proposal the work held and a person removed, brought
  back (an undo of "Remove all", a save that names it again), is the person's to keep or reject: the project's
  automatic acceptance (ADR 0031) judges only proposals that arrive for the first time on the item
  (`annotator.projects.auto_accept.accepts`, the ids `model_proposals` already records).

## Consequences

- The undo stack is the person's for the whole time the item is open, across any number of saves, and redo is its
  mirror. A step another person's save made stale is lost to that person's undo; the canvas says so at the key press.
- An undo of a saved step is a save of its own, with its own revision in the item's history (ADR 0040's live updates
  tell other readers), never a rewind of the history: the annotator's own revert of a save
  (`POST /api/annotations/<unit>/revert`) remains the Label grid's.
- What a closing page sends is best effort: a body past the 64 KiB a request that outlives its page may carry goes
  without that, and the browser's own prompt before leaving guards it.
- Automatic acceptance no longer fires on an answer saved in part whose left-out proposals a later save brings in:
  leaving one out was a person's choice (ADR 0031's "every proposal of each answer").
