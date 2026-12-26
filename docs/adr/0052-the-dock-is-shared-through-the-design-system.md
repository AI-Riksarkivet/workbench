# 0052. The dock is shared through the design system (2026-12-26)

**Status:** accepted, built; amends [0008](0008-the-dock-is-horizon-layout.md), whose "in the app's own code" it
supersedes. Source: the owner, 2026-12-26, "Yes" to moving the dock and the bell into the design system and to the
workbench using the shared dock.

## Context

The workbench and Sjöbod's console each kept a copy of one dock over horizon-layout. The copies had drifted: each had
fixed faults the other still had, in how a popped-out panel comes back, how its window is styled and how a link in it is
followed.

## Decision

- The dock is `@ui-kit/core/dock`, in the design system's repository: horizon-layout with what the library leaves to its
  host, the pure operations on a layout (`@ui-kit/core/dock/layout`), the autosave and the popout windows. It is changed
  and tested there. The library is a peer, pinned exactly in `frontend/app/package.json`, unpatched.
- The app keeps what is about a dataset, in `#lib/dock`: which panels there are and why one cannot be opened, the default
  layouts, where a view opens, the inspector, named views, links, the frame of a panel, and where a layout is stored.
- A link followed in a popped-out panel, a dialog of it included, opens in the page.

## Consequences

- A fault of the dock itself is fixed once, and reaches the app when the design system's commit is pinned.
- A move of horizon-layout is made in both repositories, and the design system's comes first.
- What only the workbench needs stays out of the package; the app builds it from the exported operations.
