# @workbench/atlas

A map of points in two dimensions, drawn with WebGPU: pan, zoom, lasso, colours by a category or a number, a legend, the
regions' names, the density under the points and, where you have them, each point's picture. It draws what you hand it
and tells you what the reader picks. It knows nothing of where the points come from: hold them in memory, or answer them
as Arrow from any store.

```svelte
<script lang="ts">
	import { AtlasMap, AtlasState, type PointSource } from '@workbench/atlas';

	const atlas = new AtlasState();
	const source: PointSource = {
		name: 'letters',
		points: { count, x, y, channels: { language: { codes, labels } }, identity: (i) => [ids[i]!] },
	};
</script>

<AtlasMap {source} {atlas} onselection={() => list(atlas.selectedIds)} onpress={(point) => open(point.key)} />
```

## What it needs

- Svelte 5, Vite (its shaders are found by `import.meta.glob`), Tailwind 4, and `@ui-kit/core`, the design system its
  buttons and colours are, with that package's own peers. Import `@workbench/atlas/styles.css` after the design system's
  `styles.css` in the sheet Tailwind builds. `@ui-kit/core` is marked an optional peer only because no registry has it:
  the map does not build without it.
- `@workbench/gpu` and `@workbench/arrow`, beside it in this workspace.
- A browser with WebGPU. Without it nothing is read and the map says why (`instead` puts your own words there).
- A place with a height: the map fills its parent.

## The points

`PointSource` is a `name` and one of two things. The name says which points they are: the same name again keeps the
camera, the selection and what is hidden; another name starts afresh.

**In memory**, `points`: `count`, `x` and `y` (`Float32Array`), and `identity(i)`, the values that name point `i`.
Optional: `rowid`, `cluster` (`Int32Array`, below 0 for none), `channels` (categories: `codes` into `labels`), `numbers`
(`Float32Array` each).

**In chunks**, `open(again)` and `chunk(ref, signal)`: for more points than a page should read at once. `chunk` answers
one chunk's bytes. `open` answers an `AtlasAssembly`: admit the manifest's bytes to the page's store, and put it together
with a `PointShape`, which says which columns name and colour the points, and, where `isSampled` says so, a sample:

```ts
const manifest = store.admit('atlas-manifest', url, version, bytes); // @workbench/arrow/store
return atlasAssemblyOf(manifest, name, shape, sample); // @workbench/atlas/points
```

Each is one Arrow IPC stream:

| Stream                  | Columns                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| manifest, a row a chunk | `id` utf8, `fragment`, `start` and `end` (rows of that fragment, `end` excluded), `rows` (its points) and `bytes`, integers; optional `min_x`, `min_y`, `max_x`, `max_y`, the box its points lie in. Schema metadata: `count`, every point there is; `whole`, the most a page reads whole; `detail`, how many points past the sample a page holds at once; `version`, which data it is of |
| chunk, a row a point    | `x`, `y` float16 or float32; `doc`, the key's field the points are grouped by; `key:<field>` for each other field of it (an integer, or text); optional `rowid` int64, `cluster` int32 (below 0 for none), `channel:<name>`, a category. Every text is a dictionary of utf8 with int32 indices. Schema metadata: `count`, and the box as `min_x` to `max_y`                               |
| sample, a row a point   | a chunk's columns, with `fragment` and `offset` uint32, which say whose chunk each point is                                                                                                                                                                                                                                                                                               |

A `fragment` is any part of your data whose rows have an order. A chunk's id must change when its rows do. A `chunk` that
fails with an error whose `status` is 404 is no longer listed: the map asks `open` again, once.

## What the reader did

`AtlasState` holds the selection, the points your search lit (`setFilter(keys)`), an item's neighbours (`near`), the
colouring and what is hidden. Make one a map and keep it where it should outlive the map; two maps on a page share
nothing. A point's key is `keyOf(identity)`. `selectedRowids()` answers the selection for a read of your own.

## The rest of the interface

- `active` rings and names a point; `centreOn` brings one into view, once a number.
- `pictures(identity)` answers a point's picture, a `key` and a `sign()` that gives its link when it is wanted.
- `mode`, `pointSize`, `filterAlpha`, `legendOpen`, `density`, `placement` are for your own toolbar, and `onfacts` tells
  it, as plain values, what may be said and offered. The map draws no toolbar.
- `card`, `instead` and `over` put your own words beside the pointer, in the map's place and over it.
- `@workbench/atlas/colours` are the map's hues, for a list that must agree with it; `@workbench/atlas/programs` its
  pipelines, for a suite that compiles every shader (`@workbench/gpu/test-hooks`).
