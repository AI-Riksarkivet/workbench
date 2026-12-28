# @workbench/atlas

A map of points in two dimensions, drawn with WebGPU: pan, zoom, lasso, colours by a category or a number, a legend, the
regions' names and, where you have them, each point's picture. It draws what you hand it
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

- Svelte 5, Vite (its shaders are found by `import.meta.glob`) and Tailwind 4.
- `apache-arrow`, one copy, your app's.
- `@ui-kit/core`, the design system its buttons and colours are, with that package's own peers. Import
  `@workbench/atlas/styles.css` after the design system's `styles.css` in the sheet Tailwind builds. It is marked an
  optional peer only because no registry has it: the map does not build without it.
- The design system's `appearance.start()` where your page can be dark: the map takes light or dark from it. A page that
  never calls it gets the light map; one that sets `dark` on `<html>` by itself gets the light map's colours on dark.
- `@workbench/gpu` and `@workbench/arrow`, beside it in this workspace.
- A browser with WebGPU. Without it nothing is read and the map says why (`instead` puts your own words there).
- A place with a height: the map fills its parent.

**What is not solved yet.** These packages are source, in no registry: they are used from a checkout of this workspace, as
`frontend/examples/atlas` does. The workspace's root patches two of their dependencies (`patches/README.md`), which an
install outside it does not: without `apache-arrow`'s, a page whose content security policy lacks `'unsafe-eval'` cannot
build an Arrow answer; without `typegpu`'s, each shader logs a warning. Copy the two patches into an app of your own.

## The points

`PointSource` is a `name` and one of two things. The name says which points they are, among all your page draws: two
servers' points need two names, since the chunks the page holds are found by it. The same name again keeps the camera, the
selection and what is hidden; another starts afresh. The map loads each `source` object it is handed, so make one and keep
it; hand it a new one to read the points again.

**In memory**, `points`: `count`, `x` and `y` (`Float32Array`), and `identity(i)`, the values that name point `i`.
`grouping`, where the points stand in groups their key names (a document's), spares a large map a key made of every
point when the first is looked up.
Optional: `rowid` (a stable row id each), `cluster` (`Int32Array`, below 0 for none), `channels` (categories: `codes` into `labels`),
`topics` (those of the channels that say what a point is about, the broadest first: they name and colour the map's regions, each a hue by its size, told once the points are in and never told again, grey being for the points of none), `numbers`
(`Float32Array` each), `version` (which data they are of, so that what was read of a column is read again when it changes).

**In chunks**, `open(signal, again)` and `chunk(ref, signal)`: for more points than a page should read at once. The signal
gives up a read the map no longer waits for. `chunk` answers one chunk's bytes. `open` answers an `AtlasAssembly`: admit the manifest's bytes to the page's store, and put it together
with a `PointShape`, which says which columns name and colour the points (its `topics` as above), and, where `isSampled` says so, a sample:

```ts
const manifest = store.admit('atlas-manifest', url, version, bytes); // @workbench/arrow/store
return atlasAssemblyOf(manifest, name, shape, sample); // @workbench/atlas/points
```

Each is one Arrow IPC stream:

| Stream                  | Columns                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| manifest, a row a chunk | `id` utf8, `fragment`, `start` and `end` (rows of that fragment, `end` excluded), `rows` (its points) and `bytes`, integers; optional `min_x`, `min_y`, `max_x`, `max_y`, the box its points lie in. Schema metadata: `count`, every point there is; `whole`, the most a page reads whole; `detail`, how many points past the sample a page holds at once; `version`, which data it is of                |
| chunk, a row a point    | `x`, `y` float16 or float32; `doc`, the key's field the points are grouped by, where the shape names one (`document`); `key:<field>` for each other field of the key (an integer, or text); optional `rowid` int64, `cluster` int32 (below 0 for none), `channel:<name>`, a category. Every text is a dictionary of utf8 with int32 indices. Schema metadata: `count`, and the box as `min_x` to `max_y` |
| sample, a row a point   | a chunk's columns, with `fragment` and `offset` uint32, which say whose chunk each point is; schema metadata `each`, how many rows a point of it stands for                                                                                                                                                                                                                                              |

A `fragment` is any part of your data whose rows have an order. A chunk's id must change when its rows do. A `chunk` that
fails with an error whose `status` is 404 is no longer listed: the map asks `open` again, once.

## What the reader did

`AtlasState` holds the selection, the points your filter finds (`setFilter(keys)`, or
`setFilterRows(has)` for one that finds more than a page names, told by row id; `only` draws them alone), an item's neighbours (`near`), the
colouring and what is hidden. Make one a map and keep it where it should outlive the map; two maps on a page share
nothing but the bytes they read. A point's key is `keyOf(identity)`.

`selectedIds` are places in the points held now, of points that are loaded and shown: a category hidden is not selected,
nor is what a filter leaves out, and both are selected again once shown: the state keeps what the gesture picked whole
(`gestureRowids()`). A large table is drawn from a sample whose places are given to other points as the view moves, and a
selection does not move with it: `selectedCount` is how many are selected, wherever the view is, and `selectedIds` those of
them held now. So keep, send or compare a selection by `selectedIdentities()` or `selectedRowids()`.

`onselection` tells of another selection, `onhover` of the point under the pointer (null for none), `onpress` of the point
pressed.

## The selection, listed and counted

```svelte
<Gallery {atlas} name={([id]) => names[id]} {pictures} onpress={(point) => open(point.key)} />
<Statistics {atlas} numbers={{ of: 'letters', columns: [{ name: 'length', label: 'Length' }], read }} />
```

`Gallery` lists the selected points as tiles, a picture where there is one and a name: a listbox, walked by the arrows,
Page Up and Down, Home and End, that draws only the rows in view, so a selection of thousands costs what a few dozen do.

`Statistics` sets the selection beside all the points: how many are in each cluster and category, counted from the
points the map holds, each weighed by the rows it stands for, and how one number is spread, which your `read` answers. Each bar says its numbers to the pointer
and the arrow keys, and a screen reader has them as text. `read(column, selected, signal)` answers a `Distribution`, for
all the points where `selected` is null, else for the `rowids` it names, counted in the steps of `like`: at most 65,536 of
them, spread evenly over a selection of `of`; it is
`lance_atlas`'s `distribution` as JSON. One column is read at a time, and a read is given up when the selection changes.
What a bound left out (`cut`, `missing`, `gone`) is said in words under the chart. `heading` is the level of the charts'
headings on your page.
A selection is counted as it was when it was made: a map drawn from a sample gives its points' places to others as the view
moves, which changes no statistic. A number needs the points' `rowid`.

- `spreadHeld(rowid, values)` is such a `read` for a number the page holds itself.
- `httpAtlas(base, shape, fetch?)` gives the map's `source` and this `read` for doors that answer what `lance_atlas`
  writes, waiting as long as a busy one asks (`Retry-After`). `examples/atlas/app.py` has those doors.

## The rest of the interface

- `active` rings and names a point; `centreOn` brings one into view, once a number.
- `pictures(identity)` answers a point's picture, a `key` and a `sign()` that gives its link when it is wanted.
- A drag moves the map, and with Shift held selects the points it is drawn round; `mode` `lasso` has the two the other way.
- A name on the map, or its row in the legend, goes to its region when pressed; the row's own buttons select its points and
  hide them. A name too long for the map is read whole under the pointer.
- `ATLAS_KEYS` are the keys the map answers while it or its legend has the focus (Escape clears the selection), for your
  page's list of shortcuts. `{@attach clearsSelection(atlas)}` has Escape do so from
  anywhere in an element of yours, the panel with your toolbar say, and `clearSelection(atlas, button)` a button of it; the
  focus goes to the map where the button goes with the selection.
- `mode`, `pointSize`, `filterAlpha`, `legendOpen`, `placement` are for your own toolbar, and `onfacts` tells
  it, as plain values, what may be said and offered: `outside`, how many points lie outside what the camera opened on, among them. `legendOpen` null has the legend open where the map is wide. The map draws no toolbar.
- `card`, `instead` and `over` put your own words beside the pointer, in the map's place and over it.
- `@workbench/atlas/test-hooks` has a page you test tell what its map drew (`installTestHooks`, `__atlasStats`); no other
  page does.
- `@workbench/atlas/colours` are the map's hues, for a list that must agree with it.
