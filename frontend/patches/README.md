# Patches

bun applies each file here to the package it names at install (`patchedDependencies` in `frontend/package.json`).
Each one changes the package's published `dist`. Every change carries its reason in a comment beside it, so the
reasons are also in the hunks. Here they are in one place.

## `bits-ui@2.24.1.patch`

- **`date-range-field.svelte.js`: a range with an end and no start.** When a `value` is written from outside with
  no start, the root still copies its start and end into the fields. Without this, the inputs keep showing ends the
  value no longer holds.
- **`use-escape-layer.svelte.js`: the global layer map holds a plain value, never a `$derived`.**
  `isResponsibleEscapeLayer` reads every registered layer's `.current`. A layer whose subtree is closing is already
  inert while still registered, and reading a derived there raises Svelte's `derived_inert` warning once for each
  layer on each Escape.
- **`focus-scope-manager.js`: what held the focus is asked of the layer's own document.** A layer gives the focus back
  to what held it when it opened, which it read from the page's document alone. In a popped-out panel's window that is
  nothing, and the focus was left on the window's body.
- **`portal.svelte`: what a menu opens in is judged by the node, not by the page's own `Element` class.** A panel in a
  window of its own opens its menus in that window's document, whose elements are instances of that window's class. A
  development build (`make app-dev`) refused them, and popping a panel out ended the page. A production build never
  makes the check.
- **`body-scroll-lock.svelte.js`, `scroll-lock.svelte` and `portal.svelte`: a document's body is locked by its own
  layers.** An open dialog or menu keeps the page behind it from taking a press or scrolling, by a style on the page's
  body. One opened in a popped-out panel's window locked the page, which takes presses beside it, and left that window's
  body as it was. The locks are now held once a document, and a layer locks the one its portal put it in.
- **`use-text-selection-layer.svelte.js`: the layer's node is a plain value that the document's pointerdown
  listener reads.** A pointerdown that closes the layer reaches the listener after the subtree went inert. Reading the
  `$derived` ref there raises the same warning.
- **`use-dismissable-layer.svelte.js` and `internal/events.js` (`wasTargetInDocument`): an outside press is judged
  by where its target was at the press.** The outside check runs 10 ms after the pointerdown (it is debounced), and it
  required the target to be in the document then. A press whose own click replaces its target has left the document
  by that time, so the layer was never dismissed. A treemap tile that drills is such a press: the tile is drawn again
  under a new key. The check now reads the event path captured at the press.

## `typegpu@0.12.12.patch`

- **`fnCore.js`: a fragment's varyings are named as themselves.** The externals pass then keeps `in.<field>` as
  written instead of warning that it is an omitted external.

## `apache-arrow@21.2.0.patch`

- **`builder/valid.js` and `.mjs`: a closure instead of a compiled function.** `new Function` is refused under a
  content security policy without `'unsafe-eval'`. The closure keeps the compiled switch's semantics and evaluates no
  code: a case that is not a literal it can read throws at creation.
