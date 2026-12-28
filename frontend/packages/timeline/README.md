# @workbench/timeline

A recording's or a video's time line, drawn with WebGPU: its waveform and spectrogram, your marks on lanes under them, and
the buttons that play it; scrolled, and zoomed until a single sample is seen. Where you want it, marks are drawn and
changed, and a film is shown exact to the frame. It plays and draws what you hand it and tells you what the reader does. It
keeps nothing and saves nothing, and asks for nothing but the addresses you give it.

```svelte
<script lang="ts">
	import { Timeline } from '@workbench/timeline';
	import { tableFromArrays } from 'apache-arrow';

	// Times are whole samples of a recording of 16,000 samples a second.
	const base = { num: 1, den: 16_000 };
	const marks = tableFromArrays({
		time_start: Int32Array.of(16_000, 136_000),
		time_end: Int32Array.of(38_400, 176_000),
		label: ['Bell', 'Horn'],
		lane: ['Bell', 'Horn'],
	});
	const colours = new Map([
		['Bell', '#d97706'],
		['Horn', '#0369a1'],
	]);
</script>

<Timeline src="/morning.flac" {base} {marks} {colours}>
	{#snippet said({ label })}{label}{/snippet}
</Timeline>
```

That plays, with the marks and no waveform: "The sound" below says what a waveform is made of. The example is three pages of
static files: `frontend/examples/timeline`.

## What it needs

- Svelte 5, Vite 8 (its shaders are found by `import.meta.glob`) and Tailwind 4.
- `@ui-kit/core`, the design system its buttons and colours are, with the peers that asks for: `bits-ui` and
  `@internationalized/date`. No registry has it: copy its line from the `dependencies` of `frontend/app/package.json`
  (`github:<owner>/ui#<commit>`), so that yours is the commit this package is built against.
- `@lucide/svelte`, its icons, and `apache-arrow`, one copy, your app's.
- `@workbench/arrow`, `@workbench/gpu`, `@workbench/keys` and `@workbench/image`, beside it in this workspace. The last
  draws a film's picture and is in your build only if you show one.
- In the sheet Tailwind builds, after Tailwind itself: `@ui-kit/core/styles.css`, then `@workbench/timeline/styles.css`.
- A browser with WebGPU. Without it the time line says why, with a button to try again; the sound still plays.

**What is not solved yet.** The packages are source, in no registry, and the workspace's root patches two of their
dependencies: `@workbench/graph`'s README says what an app outside it does about both.

## Time

Every time you give or are told is a whole number of units, and the **base** says how long one is: `{ num: 1, den: 16_000 }`
for samples at 16 kHz, `{ num: 1, den: 25 }` for the frames of a film, `{ num: 1001, den: 30_000 }` for one at 29.97 a
second. So a mark is on the sample or the frame it was put on, whatever the zoom. Without a `base` it is the microsecond.
`@workbench/timeline/time-base` turns units into seconds (`secondsOf`) and back (`unitAt`, the unit a moment is in;
`nearestUnit`, the one that begins nearest it). A media element's clock counts whole microseconds and cuts the rest, so sent
to the start of a unit it can read just before it: `hasReached` compares it with what it reads at that moment, and `unitAt`
and the span at a moment follow it.

## The time line

`Timeline` takes:

- `src`, the recording's address, with its `base`; or `playback`, for media of your own (below): one or the other, for as
  long as the time line stands. The address is asked for as it stands, with no header of yours, by an `<audio>` element. A
  server that answers byte ranges lets a long one be sought.
- `marks`: an Arrow table, a row a mark:

  | Column       | Holds                                                                            |
  | ------------ | -------------------------------------------------------------------------------- |
  | `time_start` | the unit it starts on; a row without one is no mark                              |
  | `time_end`   | the unit it ends before; null for a moment, drawn as a diamond                   |
  | `label`      | its class: written on it, and what gives it its colour                           |
  | `lane`       | the lane it is on, by name. Marks of one lane that overlap are on lines under it |

  `colours` gives each label its colour, any CSS colour; the empty name's is that of a label without one. `lanes` names the
  lanes in the order they stand in, each there whether a mark is on it or not. One that only the marks name comes after them,
  in the order met, so without `lanes` a new mark can move a lane.

- `selected`, the row of the mark selected, which is yours to say. `onpick(row)` tells you which was pressed, or reached
  by its key, or null for a press on a lane beside them all; a press on the waveform, the spectrogram or the ruler moves
  the playhead and tells nothing here. The one drawn selected stays the one you say. Without `onpick` none is selected by
  a press.
- `onpoint(row)`: the mark under the pointer, or null. A `said` snippet, handed that mark, is shown in a card above the lane
  the mark is on.
- `ontime(unit)`: where the playhead is, as it plays and wherever the reader puts it.
- `waveform` and `spectrogram`, below; `choice`, a `SpectrogramChoice`: whether the spectrogram is shown and how it looks,
  the reader's own. `new SpectrogramChoice('my-key')` keeps it in their browser under that key.
- `noun`, what the media is called in the names of its controls ("recording"), `label`, the time line's own name, and
  `class`, put on its box. `hand` is what a press and a key do beside reading, which `EditableTimeline` (below) is made with.

Bound with `bind:this`, it takes `seek(unit)`, whose arrival `ontime` does not tell you of (unless it plays, or a film
shows a frame on the way there, which you are told of, and then of the one it stops on), `play()`, `pause()`,
`zoomBy(factor)`, `showWhole()`, and `show(row)`, which brings a mark into view whole, clear of the edges and at the zoom
there is where it fits.

A row is one of the table you hand over, so the marks on the time line are hidden from the keyboard but for N and P: a list
of them beside it is how a screen reader reaches them, as the example has.

**The next recording.** Hand over its `src`, `marks`, `waveform` and `spectrogram` together. What was still on its way for
the one before is dropped, and its marks, its waveform and its length go at once.

**Who says what failed.** The time line, in plain words and with a Try again, which leaves the focus on the time line: the
recording, the waveform, the spectrogram and marks that it fetches through a function of yours. Of those it says the words
of the error you throw. What you fetch yourself is yours to say, but for a table that lacks the columns it is read by,
which the time line says.

**The keys**, while the focus is anywhere in it: `TIMELINE_KEYS` (Space plays, the arrows move the playhead, N and P go to the
next mark and the one before, M mutes) and `STRIP_KEYS` (+, − and 0 zoom). Both are tables, from `@workbench/timeline/keys`,
for a sheet of shortcuts of your own.

## The sound

The package works out nothing from the media: you give it the levels, made beforehand or on a server. In the workbench a
service of its own does (`services/derive`); `scripts/make_timeline_example.py` calls the same functions on a file.

Each is an Arrow table, or a function that fetches one, `(signal) => Promise<Table>`, called again when what it reads
changes and when the reader presses Try again.

`waveform` is one row:

| Column                              | Holds                                                                                                                                     |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `duration`, `decoded`               | the recording's length in seconds, and how much of it the levels cover                                                                    |
| `sample_rate`, `samples_per_bucket` | samples a second, and how many of them one bucket covers                                                                                  |
| `audio`                             | false for media without sound                                                                                                             |
| `floor_db`                          | the quietest level told apart, below 0: −60                                                                                               |
| `levels`                            | bytes, three a bucket: its lowest sample's size, its highest sample, and its loudness (RMS), each 255 × (dBFS − `floor_db`) ÷ −`floor_db` |
| `cut`                               | null, or what stopped the levels short of the whole: `time`, `bytes` or `length`                                                          |

`spectrogram` is `{ plan, tile }`. The plan is one row: `duration`, `decoded`, `sample_rate`, `audio`, `cut` and `floor_db` as
above, and `samples_per_column`; `bands`, 96; `low_hz` and `high_hz`, between which the bands are evenly spaced in mels;
`columns`, at the finest level; `levels`, each half as long as the one before; `coarse_level`, the first level quick to ask
for; and `tile_columns`, 4096. `tile(level, tile, signal)` answers one row for each stretch of 4096 columns: `level`, `tile`,
`columns`, `cut`, and `cells`, a byte for each band of each column, the lowest band first, on the scale `floor_db` begins.
They are asked for as they come into view, the coarse ones first, and a tile the server is too busy for is asked for again.

## Marks drawn and changed

`@workbench/timeline/edit` draws a mark and changes one. Nothing else here imports it: an app that only shows marks builds
none of it.

```svelte
<script lang="ts">
	import { EditableTimeline } from '@workbench/timeline/edit';

	let marks = $state.raw([{ start: 16_000, end: 38_400, kind: 'Bell' }]); // yours, kept as you like
	const table = $derived(tableOf(marks)); // the Arrow table above, made of them
	let selected = $state<number | null>(null);
</script>

<EditableTimeline
	src="/morning.flac"
	{base}
	marks={table}
	{colours}
	draw="stretch"
	{selected}
	ondraw={({ start, end, lane }) => (marks = [...marks, { start, end, kind: lane }])}
	onchange={(row, to) => (marks = marks.map((mark, i) => (i === row ? { ...mark, ...to } : mark)))}
	onselect={(row) => (selected = row)}
	onremove={(row) => {
		marks = marks.filter((_, i) => i !== row);
		selected = null;
	}}
/>
```

`frontend/examples/timeline/src/App.svelte` is the whole of a page round it, and `tableOf` is in `harbour.ts` beside it. It takes all `Timeline` does but `onpick`, and:

- `draw`: what a press beside every mark draws, a `'stretch'`, dragged out, or a `'moment'`; null, and it moves the playhead.
  A drag of fewer than 4 pixels on the screen is a press, and moves the playhead too. One drawn on the waveform goes
  on the first of `lanes`, and one drawn on a lane on that; `lane` names the one every mark drawn goes on instead.
- The marks stay yours. One drawn, changed or to be removed is told, and drawn from the next `marks` you hand over: a change
  you do not keep is not drawn. Undo, saving, and what a class allows are your app's.
- `selected` is yours as well. A press asks for another through `onselect`, by the same rule as `onpick`, so the playhead
  is put elsewhere by a press on the waveform and the mark selected is still there for `[` and `]`. Only the mark you then
  say is selected is taken by the pointer: by an edge, which snaps to the playhead and to other marks' edges
  (`snapping={false}` stops that), or by its body. An edge stops 4 pixels short of the other, so what is left can be taken
  again. Held past the end of the time line, the pointer scrolls it along.
- A `row` is one of the `marks` you hand over at the time you are told. You may hand over others at any time: during a
  drag they are drawn once the mark is let go, and where the row dragged is another mark in them by then, or none, the
  drag changes nothing. A row is the same mark where every column of it says the same. Another recording lets go of what
  is being drawn or moved.
- The keys (`EDIT_KEYS`): `[` and `]` start and end the selected mark at the playhead, or a new one where none is selected;
  Escape lets go of what is being drawn or moved, then of the selection; Delete removes, with `onremove`.

## Media of your own, and a film

`Playback` is one recording or video being played, for a page that has the media somewhere else than in the time line. Make
one while your component is set up, and hand it over in place of `src`:

```svelte
<script lang="ts">
	import { Playback, Timeline } from '@workbench/timeline';

	const playback = new Playback({ base: () => ({ num: 1, den: 25 }) });
</script>

<video {@attach playback.follow} src="/crossing.webm"><track kind="captions" /></video>
<Timeline {playback} noun="film" />
```

A `<video>` presents its frames about when it says. `FilmPicture` is exact: it reads the film's file, decodes it here with
WebCodecs, and shows the very frame a time names, so a step is one frame and a mark is on the frame that was seen. It needs a
parent with a height, an address that answers byte ranges, and WebM or MP4.

```svelte
<script lang="ts">
	import { Playback, Timeline } from '@workbench/timeline';
	import { FilmPicture } from '@workbench/timeline/film';

	const playback = new Playback({ base: () => ({ num: 1, den: 25 }) });
</script>

<div class="flex h-dvh flex-col">
	<FilmPicture {playback} src="/crossing.webm" label="A crossing" class="min-h-0 flex-1" />
	<Timeline {playback} noun="film" />
</div>
```

A film the browser cannot decode is shown by an element instead, and the picture says that its frames are approximate, and
why. Another `src` is another film, which waits on its first frame until it is played.

An address that stops serving is what `link` is for: `serving()` answers the one that serves now, `renew()` a fresh one.
With a `link` another `src` is a fresh address of the same film. For another film then, make the `Playback` and what shows
it anew: put them in a component of their own, in a `{#key}` on the film.

`onready(stage)` hands you the image stage to draw over (`@workbench/image`'s README); then call
`playback.transport?.shapesLoaded(stage)` once what you draw is there.

## The rest

An app that needs more than this, as the workbench's canvas does (tracks, speakers, a version compared), puts the parts
together itself: `TimeStrip`, which draws rows of its own shape (`./strip`), with `StripZoom` and `StripNotes`;
`MediaTransport`, the bar; `Sound` and `ElementTransport`; and what a drag does (`./drag`).
`packages/timeline/src/Timeline.svelte` is what that takes, in the order it takes it. `./clock`, `./region-rows`,
`./regions`, `./seek`, `./spectrogram`, `./view` and `./waveform` are the pure parts of those.
`@workbench/timeline/test-hooks` has a page you test read the film's frames; no other page does.
