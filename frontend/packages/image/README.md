# @workbench/image

A picture, or a film's frames, with labels over it, drawn with WebGPU: zoomed, panned, its labels named, pointed at and
pressed, and, where you want it, drawn and changed. It draws what you hand it and tells you what the reader does. It keeps
nothing and saves nothing. It asks for nothing but the picture's address, when it is given one.

```svelte
<script lang="ts">
	import { ImageLabels, LabelledImage } from '@workbench/image';
	import { tableFromArrays } from 'apache-arrow';

	const table = tableFromArrays({
		label: ['Boat', 'House'],
		shape_type: ['bbox', 'bbox'],
		x: Float32Array.of(640, 170),
		y: Float32Array.of(376, 165),
		width: Float32Array.of(190, 110),
		height: Float32Array.of(175, 265),
	});
	const colours = new Map([
		['Boat', '#e11d48'],
		['House', '#7c3aed'],
	]);
	const labels = new ImageLabels();
	labels.draw([{ key: 'harbour', table, colours }]);
</script>

<div class="h-96">
	<LabelledImage src="/harbour.png" label="A harbour" {labels}>
		{#snippet said({ row })}{table.getChild('label')?.get(row)}{/snippet}
	</LabelledImage>
</div>
```

The example is a page that draws labels and one that only shows them, both static files: `frontend/examples/image`.

## What it needs

- Svelte 5, Vite 8 (its shaders are found by `import.meta.glob`, its two workers are built into its own code by
  `?worker&inline`, so a content security policy needs `worker-src blob:`) and Tailwind 4.
- `@ui-kit/core`, the design system its buttons, chips and colours are, with the peers that asks for: `bits-ui` and
  `@internationalized/date`. No registry has it: it is read from its own public repository on GitHub, pinned to one commit.
  Copy its line from the `dependencies` of `frontend/app/package.json` (`github:<owner>/ui#<commit>`), so that yours is the
  commit this package is built against. It is marked an optional peer only because no registry has it: the viewer does not
  build without it.
- `@lucide/svelte`, its icons, installed by name: the design system brings one for itself, which yours need not find.
- `apache-arrow`, one copy, your app's.
- `@workbench/gpu` and `@workbench/keys`, beside it in this workspace.
- In the sheet Tailwind builds, after Tailwind itself: `@ui-kit/core/styles.css`, then `@workbench/image/styles.css`.
- A browser with WebGPU. Without it the viewer says why, with a button to try again (`refusalNote` adds your own words).
- A parent with a height: the picture fills it.

**What is not solved yet.** The packages are source, in no registry, and the workspace's root patches two of their
dependencies: `@workbench/graph`'s README says what an app outside it does about both.

## The picture

`ImageStage` is the picture alone, `LabelledImage` the same with labels; each takes:

- `src`: the picture's address, or its bytes as a `Blob`. The address is asked for as it stands, with no header of yours: for
  a picture behind a sign-in, fetch it and hand over the bytes. A server that refuses it is quoted by its status, and by the
  `detail` of a problem+json body (RFC 9457) where it answers one.
- `label`, its name for a screen reader; `keyboard`, whether it takes the keys of `STAGE_KEYS` (zoom, fit, pan); `controls`,
  whether it draws its zoom buttons (it does). `onkey(event)` is handed each key pressed on the stage that is not one of
  those, once `keyboard` is on.
- `onready(stage)`, once its first picture is drawn, with the `image` (its view: `scale`, `panX`, `panY`) and the `picture`
  (what layers are drawn over). What it answers runs before the stage goes. `onviewport(bounds)` tells of every zoom and pan,
  `onerror(failure)` of a picture that did not load, or that there is no device to draw it on. `loading` can be bound, and
  is on until the picture asked for is drawn; the one before it stays till then.
- `video`: a `<video>` whose frames are the picture. Call `stage.image.showVideoFrame()` for each it presents
  (`requestVideoFrameCallback`). `frames`: a film you decode yourself, put in the slots of `stage.picture`.

**Who says that a picture did not come.** `LabelledImage`, and `EditableImage` below, say it themselves, in plain words
and those of the server where it gave any, with a Try again; `onerror` tells your app as well. Until the picture is there no
label is drawn, so those of one page are never over another's. `ImageStage` alone only tells you, unless you give it
`saysFailure`; bind its `current` to know whether what it draws is the picture you asked for. What your app fetches itself,
to hand over as bytes, and a film, whose element is yours, are your app's to say.

A picture larger than the adapter or the memory allows is drawn smaller, and says so. Labels stay in its own pixels.

## The labels

An Arrow table, a row a label. Every column is optional but those that say where the label is, and any other is left alone:

| Column                              | Holds                                                                                                                 |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `x`, `y`, `width`, `height`         | its box, in the picture's pixels; of a path that states none, the box round it is found                               |
| `shape_type`                        | `bbox`, `rotation`, `polygon`, `polyline` (or `baseline`), `keypoint`, `mask`                                         |
| `polygon`                           | the corners of a polygon or a line: a list of floats, `[x, y, x, y, …]`                                               |
| `rotation`                          | a box's turn about its centre, in radians                                                                             |
| `mask`, `mask_height`, `mask_width` | a mask over its box: COCO's compressed run lengths, and the rows and columns they cover (`@workbench/image/mask-rle`) |
| `label`                             | its class, which gives it its colour and its name on the picture                                                      |
| `status`, `source`                  | `prediction` by a source that starts with `model:` is drawn as a proposal: thinner, lighter, with a dark edge         |

`ImageLabels` is what is shown over one picture. Make one a picture, and keep it where it should outlive the view; two on a
page share nothing. For the next page of a document hand the viewer that page's `labels` with its `src`: the ones before are
taken away.

- `draw(sets)` shows one set of labels or several, the first undermost. A set is a `key` of your own, its `table`, its
  `colours` by class (`#rrggbb`, the empty name's for a label without one), and optionally: a `style`, one object kept as long
  as it holds; a `suffix` said after each class; `links`, lines from one row's shape to another's; and for a film `tracks`
  and `pinned`, below. A table, tracks, pinned rows or links that are the same object as before are not read again.
- `pointed` is the label under the pointer, `{ key, row, x, y, mark }`; `LabelledImage` hands it to your `said` snippet, in a
  card beside the pointer.
- `selected` is the label selected and `select(label)` selects one. With `onpick` on `LabelledImage` a press selects, and
  tells you the label, or null for a press beside them all. Without it the picture is only looked at.
- `light(label)` lights one up in its class's colour, drawn stronger, as a list beside the picture is pointed at. **The names on the picture are hidden from a
  screen reader and the keyboard**: a list of the labels beside it is how those reach them, as the example has.

On a film, `show(unitOf)` says which frame each set stands at, as a whole number. A track is one object: a `group` and its
keyframes in the order of time: `index`, its row in the table; `t`, the frame; `x`, `y`, `width` and `height`, its box; and
`outside`, true where the object leaves the picture. The box between two of them is a straight line's. `pinned` gives any other row the one frame it is drawn on.

## Drawing

`@workbench/image/edit` draws a shape and changes one. Nothing else here imports it, and an app that leaves it out builds none
of it: of the example's two pages, the one that only shows holds no tool, no editor and none of their shaders.

```svelte
<script lang="ts">
	import { EditableImage, type Tool } from '@workbench/image/edit';

	let table = $state.raw(tableOf(labels)); // yours, as above
	let tool = $state<Tool>('select');
	let selected = $state<number | null>(null);
</script>

<EditableImage
	src="/harbour.png"
	label="A harbour"
	{table}
	{colours}
	{tool}
	{selected}
	ondraw={(shape) => (table = withShape(shape))}
	onchange={(row, to) => (table = withChange(row, to))}
	onselect={(row) => (selected = row)}
	onremove={(row) => (table = without(row))}
/>
```

`frontend/examples/image/src/App.svelte` is the whole of a page round it.

- The labels stay yours. A shape drawn, changed, selected or to be removed is told, and is drawn from the next `table` you
  hand over: a change you do not keep is undone by handing over a new table without it. Undo, saving, and what a class
  allows are your app's.
- The tools: `select`, `pan`, `rect`, `polygon`, `magnetic` (a polygon that finds corners), `pencil`,
  `point`, `line` and `brush`, which makes a mask. A drag moves the picture only while the tool is `pan`, so offer it.
  `onrefuse(why)` says a shape was not taken, in words for the reader: a mask too large, or a box too small, as a press
  without a drag is. A box, drawn or dragged shut, has sides of 3 pixels on the screen at the least, and of one of the
  picture's.
- `selected` is yours as well. A press asks for another through `onselect`, and the label that has the handles stays the one
  you say; a change of `selected` that is your own is not told back.
- A `row` is one of the `table` you hand over at the time you are told. You may hand over another at any time: during a drag
  it is drawn once the label is let go, and where the row dragged is another label in it by then, or none, the drag changes
  nothing. A row is the same label where every column of it says the same.
- The keys, while the picture has the focus, which a press on it gives it: the stage's (`STAGE_KEYS`), those of the shape
  being drawn (`DRAW_KEYS`: Escape gives it up, Enter closes a polygon, magnetic or not, or a painted mask,
  Backspace takes back a polygon's last corner) and, with
  `onremove`, those that remove the label selected (`SELECTED_KEYS`). Shapes are drawn with the pointer alone: a list beside
  the picture that selects is the keyboard's way to a label, as the example has.
- `buildBatchTable(schema, rows)` makes a table of new rows to append to a large one (`table.concat`), which costs the layer the
  new rows alone.

An app that needs more than this, as the workbench's canvas does (several selected at once, a film, the brush's options),
puts the parts together itself: an `ImageStage`, an `AnnotationLayer` over it, an `InteractionManager` over both and
`NameChips`, and asks `leastSide(zoom)` how short a side of a box may be. `packages/image/src/edit/EditableImage.svelte` is what that takes, in the order it takes it.

## The rest

`@workbench/image/test-hooks` has a page you test set its views and count what its layers read (`installTestHooks`); no other
page does. `./columns`, `./even-odd`, `./shape-index`, `./rows-read` and `./outline-reference` are the parts the workbench's own
canvas and its tests use as well.
