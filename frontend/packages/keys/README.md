# @workbench/keys

The keys a page is worked by, declared once, as a table, so that what a page lists is what its keys do.

- `@workbench/keys`: `Shortcut`, one entry of a table (`press`, each way of pressing it, and `does`, what it does);
  `pressed(event, shortcut)`; `printed` and `keycaps`, the keys as this keyboard prints them; `ariaKeys`, the same for
  `aria-keyshortcuts`.
- `@workbench/keys/owner`: `keyIsTaken(event)`, whether a key is a field's, a menu's or an open dialog's rather than the
  page's; `controlTakes(event)`, the same for a canvas's keys, of which a closed select or a slider takes only those that
  move it.
- `@workbench/keys/Keycaps.svelte`: a shortcut printed. Import `@workbench/keys/styles.css` where Tailwind builds your page,
  as `@workbench/atlas` asks of its own (its README, § What it needs).

```ts
const KEYS = { save: { press: ['Mod+S'], does: 'Save' } } satisfies Record<string, Shortcut>;

if (!keyIsTaken(event) && pressed(event, KEYS.save)) save();
```

It draws no list of shortcuts and holds none: a page keeps its own. It imports nothing of any app
(`frontend/.oxlintrc.json`).
