<script lang="ts">
	// A recording's time strip: a ruler, its waveform, its spectrogram where its holder asks for one, and rows of spans
	// and markers (speakers, segments, a labeling
	// layer's regions, a track's keyframes), all on one time axis, drawn with WebGPU (`strip-renderer.ts`,
	// `docs/design/renderer.md` §5.1, §5.3). Shared by the dataset's player, where it is read-only, and the labeling
	// canvas, which takes its pointer through `onpointer`.
	//
	// The view zooms and scrolls: the wheel scrolls in time, turned down or sideways, with Shift or without; with Ctrl or
	// Cmd it zooms about the pointer (a trackpad's pinch is the same event); and on the focused strip + and − zoom about
	// the playhead and 0 shows the whole recording. The zoom goes on to where one unit of the strip's times (a sample, a
	// frame) is `UNIT_PIXELS` wide (`axis.ts` `shortestSpan`); past two pixels a bucket the waveform is drawn as steps. A
	// press on the ruler or the waveform seeks, unless `onpointer` takes it; a press on a block of merged spans zooms to
	// it, the block in the middle of the view, or about the pointer where the block is wider than the view; where the strip
	// comes no closer it takes the span of it nearest the pointer. A press its holder took and holds past the strip's edge
	// scrolls the view along (`panHeld`).
	// While playing, the view follows the playhead, until the reader takes it elsewhere (`away`); held still, it goes
	// where a holder says the playhead was put (`reveal`). A holder with zoom controls of its own calls `zoomBy` and reads
	// `closest`, so every zoom stops at the same bound and says so.
	//
	// What is drawn is the view placed on the recording's own grid of pixel columns (`axis.ts`): `shown`, which the
	// ruler, the overlay and every hit test read. The GPU keeps the rows; a view writes the axis and the few instances
	// that stand for what it shows too narrow to draw, and a playing frame writes the playhead alone.
	//
	// The spectrogram lane (`spectrogram/spectrogram.ts`, `docs/design/renderer.md` §5.2) lies under the waveform and is
	// part of the sound's area: a press on it seeks. A view reads the tiles it wants (`spectrogram/tiles.ts`) and draws
	// the finest held one under each column; its pitch scale is named at its left, and the pointer over it reads the
	// time, the pitch and the level there. Whether it is shown, its contrast and its colour map are the reader's
	// (`spectrogram/choice.svelte.ts`), in the lane's own menu; hidden, it folds to a strip that offers to show it.
	import { STRIP_KEYS } from './strip-keys.ts';
	import { pressed as isKey } from '@workbench/keys';
	import { frameIn, observeSize } from '@ui-kit/core/element-size';
	import { textWidth } from '@workbench/gpu/text-width';
	import { onMount, tick, untrack, type Snippet } from 'svelte';
	import { appearance } from '@ui-kit/core/appearance';
	import { Button } from '@ui-kit/core/button';
	import * as Popover from '@ui-kit/core/popover';
	import { Select } from '@ui-kit/core/select';
	import { Slider } from '@ui-kit/core/slider';
	import { Eye, EyeOff, SlidersHorizontal } from '@lucide/svelte';
	import { themeRgba } from '@workbench/gpu/theme-colours';
	import { perfMeter } from '@workbench/gpu/perf';
	import PerfReadout from '@workbench/gpu/PerfReadout.svelte';
	import {
		axisOf,
		closest as closestOf,
		ladder,
		shortestSpan,
		steps,
		unitMoment,
		unitsPerPixel,
		BUCKET_PARTS,
		type Axis,
	} from './axis.ts';
	import { words } from '@workbench/gpu/words';
	import { StripRenderer, type AxisUniform, type CountsRow } from './strip-renderer.ts';
	import { clockDecimals, formatClockRange, formatClockTo } from '../clock.ts';
	import { MICROSECONDS, secondsOf, unitAt, type TimeBase } from '../time-base.ts';
	import {
		blockLabel,
		contents,
		columnCounts,
		hitTest,
		indexRows,
		lowerBound,
		narrowIn,
		narrowRuns,
		packNarrow,
		packRows,
		pickedInBlocks,
		rangesIn,
		shortCount,
		spanAtTime,
		spanInBlock,
		stripHeight,
		ticks,
		tickStep,
		DENSE_MARKS,
		DENSE_ROWS,
		DENSITY_COLUMNS,
		MIN_SPAN_PX,
		NARROW_PX,
		RULER,
		WAVE,
		type Block,
		type Grip,
		type Instances,
		type Rgba,
		type StripColours,
		type StripHit,
		type StripRow,
		type TilesNote,
	} from './strip.ts';
	import {
		clampView,
		edgeSpeed,
		follow,
		panBy,
		showing,
		wholeView,
		zoomAt,
		type TimeView,
	} from './view.ts';
	import type { Waveform } from '../waveform/peaks.ts';
	import {
		cellAt,
		levelFor,
		levelOf,
		pitchLabel,
		pitchOf,
		pitchTicks,
		tileKey,
		wanted,
		bandUnder,
		COLOUR_MAPS,
		type SpectrogramPlan,
		type TileKey,
	} from '../spectrogram/spectrogram.ts';
	import { LOOK_GAP_DB, SpectrogramChoice } from '../spectrogram/choice.svelte.ts';
	import { TileReads, type ReadTile } from '../spectrogram/tiles.ts';

	let {
		duration,
		currentTime,
		view = $bindable(wholeView(0)),
		closest = $bindable(false),
		whole = $bindable(true),
		base = MICROSECONDS,
		waveform,
		waveNote = null,
		waveHeight = WAVE,
		spectrogram = null,
		spectrogramNote = null,
		spectrogramHeight = 0,
		choice = new SpectrogramChoice(),
		readTile,
		tilesNote = $bindable(null),
		rows = [],
		selected = [],
		playing = false,
		clock,
		ticker,
		onseek,
		onpointer,
		onhover,
		grip,
		label = 'Time line',
		overlay,
		class: className,
	}: {
		/** The recording's length (`timeline.ts` `mediaLength`, the longer of its element's and its waveform's): the
		 *  strip spans it and bounds its views and seeks by it. */
		duration: number;
		currentTime: number;
		view?: TimeView;
		/** Whether the view is the closest the strip shows, for a holder's own zoom control to say: the strip's to
		 *  write, never its holder's. */
		closest?: boolean;
		/** Whether the view is the whole recording, for the same; the strip's to write. */
		whole?: boolean;
		/** What the rows' times are whole numbers of (`time-base.ts`): the item's samples or frames. */
		base?: TimeBase;
		/** The waveform, once read; null while it is read or when there is none. */
		waveform: Waveform | null;
		/** What to say in the waveform's lane instead of drawing it (loading, no sound, a failure), or null. */
		waveNote?: string | null;
		/** The waveform lane's height in pixels; 0 draws none. */
		waveHeight?: number;
		/** The spectrogram's plan, once read; null while it is read or when there is none. */
		spectrogram?: SpectrogramPlan | null;
		/** What to say in the spectrogram's lane instead of drawing it (loading, no sound, a failure), or null. */
		spectrogramNote?: string | null;
		/** The spectrogram lane's height in pixels, under the waveform (the `choice`'s `height`: shown, or folded);
		 *  0 draws none. */
		spectrogramHeight?: number;
		/** Whether the lane is shown and how it looks, the reader's to change in its menu. */
		choice?: SpectrogramChoice;
		/** Reads one of the spectrogram's tiles. */
		readTile?: ReadTile;
		/** What the strip says of its spectrogram's tiles, for its holder to say under it beside its cut notes
		 *  (`StripNotes`): the last read that failed, with what asks for it again, until one succeeds, or a tile cut short
		 *  by a bound; the strip's to write. */
		tilesNote?: TilesNote | null;
		rows?: readonly StripRow[];
		/** The picks drawn selected (`strip.ts` `StripSpan.pick`): four at the most. Changing it uploads no row. */
		selected?: readonly number[];
		playing?: boolean;
		/** The playhead as the element has it now, read on each tick while it plays. */
		clock?: () => number;
		/** What paces the playhead while it plays: called with a tick, it calls it on each beat until the function it
		 *  returns is called. A video passes its presented frames, so the strip is drawn no more often than the picture;
		 *  without one, every frame the display shows. */
		ticker?: (tick: () => void) => () => void;
		onseek?: (t: number) => void;
		/** A press, a move with it held, and its release, with what they are over. True when the caller took the press, so
		 *  it does not seek. A press on a block of merged spans that zooms to it is the strip's own and is not passed
		 *  on; where the strip can show the block no closer, the press is passed on as one on the span of it nearest
		 *  the pointer. A press taken and held past the strip's edge scrolls it, and is told of as a move at that edge, for
		 *  as long as its moves are taken. A press taken ends in one 'up', or in a 'cancel' where the browser took the
		 *  pointer away, which nobody let go of. */
		onpointer?: (
			kind: 'down' | 'move' | 'up' | 'cancel',
			hit: StripHit,
			event: PointerEvent,
		) => boolean | void;
		/** What the pointer is over with no press held, and where on the strip; null once it leaves. */
		onhover?: (hit: StripHit | null, at: { x: number; y: number }) => void;
		/** What a press on what the pointer is over would do, for the pointer to show; null where it is the strip's own. */
		grip?: (hit: StripHit) => Grip | null;
		label?: string;
		/** Drawn over the strip, inside its box: the caller's DOM over the canvas (a region's handles, its class). `view`
		 *  is the stretch as it is drawn. */
		overlay?: Snippet<[{ view: TimeView; width: number; top: (row: string) => number }]>;
		class?: string;
	} = $props();

	let host = $state<HTMLDivElement | null>(null);
	let canvas = $state<HTMLCanvasElement | null>(null);
	/** The width of the rows' names, beside the axis: the spans start at its right, so a name never covers one. */
	const GUTTER = 84;
	let width = $state(0);
	let renderer: StripRenderer | null = null;
	/** Whether the renderer is set up on the device: false before, and from a loss of the device to its restore. */
	let drawable = $state(false);
	let failure = $state<string | null>(null);
	/** The two that hide the spectrogram and show it, each in the other's place. */
	let hideButton = $state<HTMLElement | null>(null);
	let showButton = $state<HTMLElement | null>(null);
	/** Hides or shows the spectrogram: the button pressed goes with it, and the focus to the one that undoes it. */
	async function showSpectrogram(shown: boolean): Promise<void> {
		choice.shown = shown;
		await tick();
		(shown ? hideButton : showButton)?.focus();
	}
	let colours = $state.raw<StripColours | null>(null);
	/** The performance readout's meter, only while `perf=1` is on (`@workbench/gpu/perf`); null costs a check a frame. */
	const meter = perfMeter('time strip', { rebuilds: true });

	/** The waveform's lane, the spectrogram's under it, and the two as the sound's area, which the rows lie under. */
	const waveLane = $derived(waveHeight);
	const specLane = $derived(spectrogramHeight);
	const wave = $derived(waveLane + specLane);
	const height = $derived(stripHeight(rows, wave));
	// How long the recording is, as its holder bounds its element and its edits by it (`mediaLength`).
	const length = $derived(Number.isFinite(duration) && duration > 0 ? duration : 0);
	const known = $derived(length > 0);

	function readColours(): StripColours {
		return {
			wave: themeRgba('--primary', '#3b82f6', 0.4),
			waveRms: themeRgba('--primary', '#3b82f6', 0.9),
			waveCut: themeRgba('--muted-foreground', '#888', 0.18),
			// The zero line and the rows' rules are lines a reader must find, so the strong line, not the hairline
			// `--border`, which is 9 % white on the dark themes.
			baseline: themeRgba('--field-line', '#888', 0.9),
			lane: themeRgba('--border-strong', '#ccc', 1),
			tick: themeRgba('--muted-foreground', '#888', 0.7),
			playhead: themeRgba('--destructive', '#e11d48', 1),
			selection: themeRgba('--ring', '#3b82f6', 1),
			block: themeRgba('--muted-foreground', '#888', 0.55),
			density: themeRgba('--primary', '#3b82f6', 1),
			parts: [themeRgba('--block-2', '#93c5fd', 1), themeRgba('--block-3', '#60a5fa', 1)],
		};
	}

	// The colours are the page's tokens: read again whenever the theme, mode or accent changes, in an effect, so once
	// the page carries the new tokens.
	$effect(() => {
		void appearance.resolved;
		colours = readColours();
	});

	onMount(() => {
		if (!canvas) return;
		const made = new StripRenderer(canvas, {
			meter,
			draw,
			ready: () => {
				drawable = true;
				failure = null;
			},
			lost: () => (drawable = false),
			refused: (reason) => {
				drawable = false;
				failure = reason;
			},
			ratioChanged: (ratio) => (dpr = ratio),
		});
		dpr = made.ratio;
		renderer = made;
		return () => {
			made.close();
			renderer = null;
			meter?.dispose();
		};
	});

	// The waveform's levels go to the GPU when the waveform arrives or is another, outside any frame; the renderer keeps
	// only the one named last, and uploads it again itself on the device made after a loss.
	$effect(() => {
		renderer?.setWaveform(waveLane > 0 ? waveform : null);
		renderer?.requestFrame();
	});

	// The element's time; while it plays, the time read on each tick of the follow loop below, so the element's own
	// time updates (a few a second) draw nothing the ticks do not.
	let ticked = $state<number | null>(null);
	const playhead = $derived(playing && ticked !== null ? ticked : currentTime);

	// ── the axis ──
	/** What the waveform's buckets are counted in; null where the strip draws none, and the columns are the view's. */
	const grid = $derived(
		waveLane > 0 && waveform && waveform.audio
			? { sampleRate: waveform.sampleRate, samplesPerBucket: waveform.samplesPerBucket }
			: null,
	);
	/** Device pixels to a CSS pixel: the canvas's own window's ratio, which its renderer follows (`Surface.ratio`). */
	let dpr = $state(1);
	/** The shortest stretch the strip shows: one unit of its times `UNIT_PIXELS` wide (`axis.ts`). */
	const shortest = $derived(shortestSpan(width, dpr, base, grid, length));
	/** The axis drawn last: a view of the same zoom keeps its columns' width to the bit (`axis.ts`). */
	let heldAxis: Axis | null = null;
	const axis = $derived.by(() => {
		const next = axisOf(clampView(view, length, shortest), Math.max(1, width), dpr, grid, heldAxis);
		heldAxis = next;
		return next;
	});
	/** The stretch as it is drawn. */
	const shown = $derived<TimeView>({ start: axis.start, end: axis.end });
	/** The seconds a CSS pixel lasts, and the strip's units in one. */
	const pixelSeconds = $derived(axis.columnSeconds * axis.dpr);
	const pixelUnits = $derived(unitsPerPixel(axis, base));
	const origin = $derived(unitMoment(axis.start, base));
	/** Where unit `unit` is drawn, in CSS pixels from the strip's left edge. */
	const pixelOf = (unit: number): number => (unit - origin.unit - origin.fraction) / pixelUnits;
	const xOfSeconds = (t: number): number => (t - axis.start) / pixelSeconds;
	/** A span of fewer units than this is narrower than `NARROW_PX`: the same whole number the shader compares with. */
	const narrowUnits = $derived(
		Math.min(0xffff_ffff, Math.max(1, Math.ceil(NARROW_PX * pixelUnits))),
	);

	// ── what the GPU holds ──
	const index = $derived(indexRows(rows, wave));
	// The rows' instances are packed when a row or a colour changes and held between views. With the readout on, the
	// packing's time is carried into the prepare of the frame that draws it: this runs before that frame's callback.
	const packed = $derived.by(() => {
		if (colours === null) return null;
		const began = meter ? performance.now() : 0;
		const instances = packRows(index, colours);
		meter?.carry(began);
		return instances;
	});
	/** The rows whose marks in view are past `DENSE_MARKS`: each drawn as a count a column. Only the strip's first
	 *  `DENSE_ROWS` rows can be; a row after them draws every mark (`strip.ts`). */
	const dense = $derived.by(() => {
		const from = origin.unit;
		const to = from + pixelUnits * width;
		const out: number[] = [];
		for (let r = 0; r < index.length && r < DENSE_ROWS; r += 1) {
			const marks = index[r]?.marks;
			if (!marks || marks.length <= DENSE_MARKS) continue;
			if (lowerBound(marks, to) - lowerBound(marks, from) > DENSE_MARKS) out.push(r);
		}
		return out;
	});
	const denseRows = $derived(new Set(dense.map((r) => index[r]?.row.id)));
	/** The columns the counts are taken over: one a CSS pixel, fewer and wider on a strip past the texture's width. */
	const countColumns = $derived(Math.max(1, Math.min(DENSITY_COLUMNS, Math.floor(width))));
	// What is too narrow to draw as it is at this zoom, over the whole of each row: found again when the zoom or a row
	// changes, one walk a row, so a block holds the same spans wherever a scroll cuts it.
	const NONE: readonly number[] = [];
	const runs = $derived(narrowRuns(index, narrowUnits));
	// The selected spans that stand inside a block, which is then drawn selected. Held as text so a selection outside
	// every block, the usual one, leaves the view's instances as they are.
	const pickedKey = $derived(pickedInBlocks(runs, index, selected).join(','));
	const picked = $derived(pickedKey === '' ? NONE : pickedKey.split(',').map(Number));
	/** Per row, how many of its spans are merged into how many blocks at this zoom, over the whole row. */
	const merged = $derived(
		new Map(
			index.map(({ row }, r) => {
				const blocks = runs.rows[r]?.blocks ?? [];
				return [row.id, { blocks: blocks.length, spans: blocks.reduce((n, b) => n + b.count, 0) }];
			}),
		),
	);
	// What of it the view shows, found again when the view changes: a binary search a row.
	const viewed = $derived.by(() => {
		if (colours === null || packed === null || width <= 0) return null;
		const began = meter ? performance.now() : 0;
		const from = origin.unit;
		const narrow = narrowIn(runs, index, from, from + pixelUnits * width);
		const counts: CountsRow[] = [];
		const tally = new Uint32Array(countColumns);
		for (const r of dense) {
			const marks = index[r]?.marks;
			if (!marks) continue;
			const step = (pixelUnits * width) / countColumns;
			const most = columnCounts(marks, from + origin.fraction, step, countColumns, tally);
			const texels = new Uint8Array(DENSITY_COLUMNS);
			for (let c = 0; c < countColumns; c += 1) {
				const n = tally[c] ?? 0;
				texels[c] = n === 0 ? 0 : Math.max(1, Math.round((255 * n) / most));
			}
			counts.push({ row: r, texels });
		}
		const instances = packNarrow(narrow, index, packed, dense, colours, height, picked);
		meter?.carry(began);
		return { narrow, counts, instances };
	});
	const noNarrow = { blocks: [], lone: [] };
	/** The stretches of the rows' instances this view can show: all the GPU is asked to draw of them. A marker is
	 *  drawn 7 pixels either side of its moment. */
	const ranges = $derived(
		packed === null
			? NONE
			: rangesIn(
					index,
					packed,
					origin.unit,
					origin.unit + Math.ceil(pixelUnits * width) + 1,
					Math.ceil(8 * pixelUnits),
				),
	);

	const playheadWords = $derived.by((): readonly [number, number, number] => {
		// Playing, where the element's clock is; held, on the unit it falls in, exactly.
		const at = playing ? unitMoment(playhead, base) : { unit: unitAt(playhead, base), fraction: 0 };
		return [...words(at.unit), at.fraction];
	});

	const NO_LINE: Rgba = [0, 0, 0, 0];
	const axisUniform = $derived.by((): AxisUniform | null => {
		if (colours === null) return null;
		const step = tickStep(shown, width);
		const phase = axis.start / step;
		const levels = grid && waveform ? waveform.levels : [];
		const at = ladder(axis.bucketsQ);
		const level = Math.max(0, Math.min(at.level, levels.length - 1));
		const buckets = levels[0]?.count ?? 0;
		const columnOf = (bucket: number): number =>
			axis.bucketsQ > 0
				? Math.min(0xffff_ffff, Math.ceil((bucket * BUCKET_PARTS) / axis.bucketsQ))
				: 0;
		// Shaded only where the decode says it stopped: sound that ends before its picture does is whole, and empty
		// after its end like any silence.
		const cut = grid !== null && waveform !== null && waveform.cut !== null;
		const mask = dense.reduce((bits, r) => (bits | (1 << r)) >>> 0, 0);
		return {
			origin: words(origin.unit),
			originFraction: origin.fraction,
			pixelsPerUnit: 1 / pixelUnits,
			narrow: narrowUnits,
			first: axis.first,
			bucketsQ: axis.bucketsQ,
			level,
			triple: at.triple && level === at.level,
			steps: steps(axis),
			dataEnd: columnOf(buckets),
			cutTo:
				cut && grid ? columnOf((waveform.duration * grid.sampleRate) / grid.samplesPerBucket) : 0,
			dense: mask,
			ruler: RULER,
			waveTop: RULER,
			waveHeight: waveLane,
			tickPhase: phase - Math.floor(phase),
			tickScale: axis.columnSeconds / step,
			densityScale: countColumns / Math.max(1, width),
			selected,
			wave: colours.wave,
			waveRms: colours.waveRms,
			waveCut: colours.waveCut,
			// No line through the words that stand where a waveform is not.
			baseline: grid ? colours.baseline : NO_LINE,
			tick: colours.tick,
			selection: colours.selection,
		};
	});

	// ── the spectrogram ──
	/** The plan the lane draws: none without a lane, hidden, or without sound. */
	const plan = $derived(specLane > 0 && choice.shown && spectrogram?.audio ? spectrogram : null);
	/** The reads of the plan's tiles, made again for another plan. */
	const tileReads = $derived.by(() => {
		if (!plan) return null;
		// The holder's reader as it is at each read: one made again for the same plan keeps the tiles read.
		const reads: TileReads = new TileReads(
			(level, tile, signal) =>
				readTile
					? readTile(level, tile, signal)
					: Promise.resolve({ ok: false, status: 0, detail: 'nothing reads its tiles' }),
			() => {
				tileFailure = reads.failure;
				tileCut = reads.cut;
				tileReading = reads.readingFiner;
				tileArrivals = reads.arrivals;
				renderer?.requestFrame();
			},
			plan.coarseLevel,
		);
		return reads;
	});
	/** What the last tile read that failed answered, until one succeeds; the bound that cut a tile short; and whether a
	 *  tile of the level drawn is being decoded, the view showing a coarser one meanwhile. */
	let tileFailure = $state<string | null>(null);
	let tileCut = $state<string | null>(null);
	let tileReading = $state(false);
	/** How many tiles have arrived, as a state: what the strip says of its drawn level reads it. */
	let tileArrivals = $state(0);
	$effect(() => {
		// A plan that names its own cut is said so by the strip's holder; the tiles it cut are not said again.
		const reads = tileReads;
		tilesNote = tileFailure
			? {
					said: `Part of the spectrogram could not be read: ${tileFailure}`,
					again: () => {
						reads?.retry();
						focus();
					},
				}
			: tileCut && !plan?.cut
				? {
						said: `Part of the spectrogram was built short of its stretch: the build stopped at the ${tileCut} bound.`,
						again: null,
					}
				: null;
	});
	$effect(() => {
		const reads = tileReads;
		tileFailure = null;
		tileCut = null;
		tileReading = false;
		tileArrivals = 0;
		renderer?.setSpectrogram(reads ? plan : null);
		renderer?.requestFrame();
		return () => reads?.close();
	});
	/** Where the view falls on the plan's base columns: its first device column's, and how many a device column holds. */
	const specPlace = $derived.by(() => {
		if (!plan) return null;
		const perSecond = plan.sampleRate / plan.samplesPerColumn;
		const at = axis.start * perSecond;
		const origin = Math.floor(at);
		return {
			top: RULER + waveLane,
			height: specLane,
			origin,
			fraction: at - origin,
			perColumn: axis.columnSeconds * perSecond,
		};
	});
	/** The tiles the view draws from, finest first: its level's over its stretch, and every coarser level's; the same
	 *  array while the keys are the same, so a scroll within the tiles held asks nothing of the reads or the frame. */
	let wantedLast: readonly TileKey[] = [];
	const specWant = $derived.by(() => {
		if (!plan || !specPlace) return (wantedLast = []);
		const columns = Math.ceil(width * axis.dpr);
		const level = levelFor(plan, specPlace.perColumn);
		const keys = wanted(
			plan,
			specPlace.origin,
			specPlace.origin + columns * specPlace.perColumn,
			level,
		);
		const same =
			keys.length === wantedLast.length &&
			keys.every((key, i) => tileKey(key) === tileKey(wantedLast[i] ?? key));
		return same ? wantedLast : (wantedLast = keys);
	});
	$effect(() => {
		const reads = tileReads;
		reads?.want(specWant);
		tileReading = reads?.readingFiner ?? false;
	});
	/** The spectrogram a frame draws, as the renderer takes it; another object when the view, the tiles wanted or the
	 *  look change, and the tiles' arrivals read as they are. */
	const specFrame = $derived.by(() => {
		const reads = tileReads;
		if (!plan || !specPlace || !reads) return null;
		return {
			place: specPlace,
			want: specWant,
			arrived: (key: TileKey) => reads.get(key),
			get arrivals() {
				return reads.arrivals;
			},
			look: choice.look,
			floorDb: plan.floorDb,
		};
	});
	/** Whether every tile of the level the view draws has arrived (`drawn`), or the lane stands in for some with a
	 *  coarser one or nothing (`reading`); none without a plan. Said on the strip (`data-spectrogram`), so a reader of
	 *  its pixels waits for the picture rather than a moment. */
	const specState = $derived.by((): 'drawn' | 'reading' | null => {
		const reads = tileReads;
		void tileArrivals;
		if (!plan || !reads) return null;
		const level = specWant[0]?.level;
		return specWant.every((key) => key.level !== level || reads.get(key) !== null)
			? 'drawn'
			: 'reading';
	});
	/** The pitches the lane's scale names, as heights from its top. */
	const pitchMarks = $derived(
		plan
			? pitchTicks(plan).map(({ label, at }) => ({
					label,
					top: RULER + waveLane + (1 - at) * specLane,
				}))
			: [],
	);
	/** The time, the pitch and the level under the pointer over the lane, where a tile there has arrived. */
	function heardAt(x: number, y: number): string | null {
		const reads = tileReads;
		if (!plan || !specPlace || !reads || y < specPlace.top || y >= specPlace.top + specLane)
			return null;
		const band = bandUnder(y, specPlace.top, specLane, dpr);
		const seconds = shown.start + (x / Math.max(1, width)) * (shown.end - shown.start);
		const base = Math.floor((seconds * plan.sampleRate) / plan.samplesPerColumn);
		const cell = cellAt(specWant, (key) => reads.get(key), base, band);
		if (cell === null) return null;
		const level = Math.round(levelOf(plan, cell));
		return `${formatClockTo(seconds, tickDecimals + 1)} · ${pitchLabel(pitchOf(plan, band))} · ${level} dB`;
	}

	/** The rows' instances drawn last: others are a rebuild, counted for the performance readout. The few instances
	 *  that stand for what a view shows too narrow to draw are the view's upload, not a rebuild. */
	let drawnRows: Instances | null = null;
	/** The waveform whose first frame is still to be marked for the readout. */
	let unmarked: Waveform | null = null;
	$effect(() => {
		unmarked = meter ? waveform : null;
	});

	/** While the strip paces its own playhead: what reads the element's clock, in each frame before it is drawn. */
	let beat: (() => void) | null = null;

	function draw(): void {
		const r = renderer;
		if (beat) {
			// The playhead is read in the frame that draws it, and the next frame asked for from inside this one: an ask
			// from an animation-frame callback of the strip's own would find this frame still pending and be dropped, and
			// the strip would draw every other frame.
			beat();
			r?.requestFrame();
		}
		if (!r?.drawable || !packed || !viewed || !axisUniform) {
			// Nothing can be drawn yet: the ask this frame answered is not left to stretch a later frame's wait.
			meter?.withdraw();
			return;
		}
		meter?.begin();
		if (packed !== drawnRows) {
			meter?.rebuilt();
			drawnRows = packed;
		}
		// Asked before the draw, which submits the frame: asked after it, the moment would be the next frame's.
		if (meter && unmarked !== null && unmarked.audio) {
			unmarked = null;
			meter.atSubmit((at) => performance.mark('workbench.waveform drawn', { startTime: at }));
		}
		const drew = r.draw({
			width,
			height,
			dpr: axis.dpr,
			axis: axisUniform,
			rows: packed,
			ranges,
			narrow: viewed.instances,
			counts: viewed.counts,
			playhead: playheadWords,
			spectrogram: specFrame,
		});
		if (!drew) meter?.withdraw();
	}

	// Drawn again whenever what it shows changes: its instances, the axis, the playhead, the size. Several
	// changes in one frame (a tick, the element's time, a row) are one draw, at the next animation frame
	// (the surface's scheduler, `@workbench/gpu/surface`), which also draws once the device is set up.
	$effect(() => {
		void [packed, viewed, ranges, axisUniform, playheadWords, width, height, specFrame];
		renderer?.requestFrame();
	});

	/** Every frame the strip draws, which while this runs is every frame the display shows: the beat a strip with no
	 *  ticker of its own is paced by (`draw`). */
	const everyFrame = (tick: () => void): (() => void) => {
		beat = tick;
		renderer?.requestFrame();
		return () => (beat = null);
	};

	/** Whether the reader has taken the view elsewhere since the playhead was last put somewhere or played: it stays there
	 *  then until the playhead comes into it. */
	let away = false;

	// While it plays the playhead is read on each tick, and the view moves on when the playhead leaves it.
	$effect(() => {
		if (!playing || !clock) {
			ticked = null;
			return;
		}
		away = false;
		const read = clock;
		return (ticker ?? everyFrame)(() => {
			const t = read();
			ticked = t;
			const next = follow(shown, t, length, 0.05);
			if (next === shown) away = false;
			else if (!away) view = next;
		});
	});

	// A recording whose length becomes known (or changes: a longer one read after the first) is shown whole,
	// unless its holder or its reader has already chosen a stretch of it.
	let shownFor = -1;
	$effect(() => {
		if (!known || length === shownFor) return;
		const before = shownFor;
		shownFor = length;
		const current = untrack(() => view);
		if (
			current.end > length ||
			current.end - current.start <= 0 ||
			// The whole of the length it had: held to whole pixel columns, so within two of them of its end.
			(current.start === 0 &&
				(current.end === 1 || current.end >= before - 2 * untrack(() => axis.columnSeconds)))
		)
			view = wholeView(length);
	});

	function point(e: PointerEvent | WheelEvent): { x: number; y: number } {
		const box = host?.getBoundingClientRect();
		return { x: e.clientX - (box?.left ?? 0), y: e.clientY - (box?.top ?? 0) };
	}

	function hitAt(x: number, y: number, grab?: number): StripHit {
		return hitTest({
			start: axis.start,
			pixelSeconds,
			pixelOf,
			index,
			narrow: viewed?.narrow ?? noNarrow,
			dense,
			wave,
			x,
			y,
			grab,
		});
	}

	function hit(e: PointerEvent): StripHit {
		const { x, y } = point(e);
		return hitAt(x, y);
	}

	/** Puts the focus on the strip: where a press of Try again leaves it, whose button goes with what it said. */
	export function focus(): void {
		host?.focus();
	}

	/** Brings the playhead, put at `t`, into view where its line would be drawn outside it, at the zoom the view has;
	 *  where playing left it there (`stopped`), only when the reader has not taken the view elsewhere. The strip's own
	 *  length bounds it, which is known from the waveform before the media element has read its own. While a press on the
	 *  strip is held past its edge the view goes no further than the pointer has: with the margin a jump leaves, every
	 *  move of the pointer would take it a tenth of itself on. */
	export function reveal(t: number, stopped = false): void {
		if (stopped && away) return;
		away = false;
		const at = secondsOf(unitAt(t, base), base);
		if (known && (at < shown.start || at > shown.end))
			view = follow(shown, at, length, pressed ? 0 : undefined);
	}

	/** Brings the stretch from `start` to `end`, in seconds, into view whole and clear of the edges, at the zoom the view
	 *  has where it fits. */
	export function show(start: number, end: number): void {
		if (!known) return;
		away = true;
		view = showing(shown, start, end, length);
	}

	/** Shows the whole recording. */
	export function showWhole(): void {
		if (known) view = wholeView(length);
	}

	/** Zoom by `factor` (above 1 closer) about the moment `at`, the playhead by default, no closer than the strip
	 *  shows (`shortest`): the one zoom the strip's keys, its wheel and its holder's own controls all take. */
	export function zoomBy(factor: number, at: number = playhead): void {
		if (known) view = zoomAt(shown, at, factor, length, shortest);
	}

	/** The seconds `px` CSS pixels of the time axis last, at the view as it is drawn. */
	export const secondsIn = (px: number): number => px * pixelSeconds;

	const zoomed = $derived(known && shown.end - shown.start < length - axis.columnSeconds);
	// Whether this is the closest the strip shows, or the whole recording, told to its holder (`closest`, `whole`).
	$effect(() => {
		closest = known && width > 0 && closestOf(axis, width, grid, shortest);
		whole = !zoomed;
	});

	/** How much closer a press on a block wider than the view comes. */
	const INTO_BLOCK = 4;
	/** A block's own stretch in the middle of the view, a twentieth of it clear on each side (the shortest the strip
	 *  shows, where the block is shorter than that): its spans drawn apart, or in smaller blocks. Where the block fills the
	 *  view already, closer about `at`, the moment pressed. Null where the strip comes no closer: the block cannot be
	 *  parted (spans of no length, or at one moment). */
	function closerOn(block: Block, at: number): TimeView | null {
		const start = secondsOf(block.start, base);
		const end = secondsOf(block.end, base);
		const span = Math.max((end - start) * 1.1, shortest);
		const from = (start + end) / 2 - span / 2;
		const next = clampView({ start: from, end: from + span }, length, shortest);
		// Closer by a device column at the least: a view the bound rounds back to the same columns is no zoom.
		const closer = (to: TimeView): boolean =>
			to.end - to.start < shown.end - shown.start - axis.columnSeconds;
		if (closer(next)) return next;
		const into = zoomAt(shown, at, INTO_BLOCK, length, shortest);
		return closer(into) ? into : null;
	}

	let seeking = false;
	let pressed = false;
	/** The pointer's look while a press its holder took is held: as it was when it began. */
	let gripped = $state<string | null>(null);

	/** What the pointer is on while a press its holder took is held: past the strip's edge, what is at that edge. */
	const heldHit = (e: PointerEvent): StripHit => {
		const { x, y } = point(e);
		return hitAt(Math.min(width, Math.max(0, x)), y);
	};
	/** Where a press held past the strip's edge is, its last move, and what stops the scroll that makes; null within. */
	let outside: { past: number; e: PointerEvent; stop: () => void } | null = null;
	function stopPan(): void {
		outside?.stop();
		outside = null;
	}
	/** Scrolls the view along while the press `e` moved last is held past the strip's edge, and tells its holder of the
	 *  move that makes, until it is back within the strip, let go of, or its holder takes no more of it. One scroll a
	 *  press: a hand is never still, and each move changes only how fast it goes. */
	function panHeld(e: PointerEvent): void {
		const { x } = point(e);
		const past = x < 0 ? x : Math.max(0, x - width);
		if (past === 0) return stopPan();
		if (outside) {
			outside = { ...outside, past, e };
			return;
		}
		let last: number | null = null;
		// Whole pixels alone: the view stands on whole columns, and would drop the part of one a slow scroll moves a frame.
		let owed = 0;
		const each = (now: number): void => {
			if (!outside) return;
			owed += (edgeSpeed(outside.past) * (now - (last ?? now))) / 1000;
			last = now;
			const pixels = Math.trunc(owed);
			owed -= pixels;
			if (pixels !== 0) {
				away = true;
				view = panBy(shown, pixels * pixelSeconds, length);
				if (!onpointer?.('move', heldHit(outside.e), outside.e)) {
					outside = null;
					return;
				}
			}
			outside.stop = frameIn(host, each);
		};
		outside = { past, e, stop: frameIn(host, each) };
	}
	onMount(() => stopPan);
	function onpointerdown(e: PointerEvent): void {
		if (!known || e.button !== 0) return;
		let h = hit(e);
		if (h.area === 'row' && h.block) {
			const closer = closerOn(h.block, h.t);
			if (closer) {
				view = closer;
				away = true;
				return;
			}
			// The strip shows this block as close as it shows anything: the press is on the span of it nearest the
			// pointer, by its body, so it is still picked and moved.
			const at = index[h.block.row];
			const unit = origin.unit + origin.fraction + point(e).x * pixelUnits;
			h = { ...h, block: null, edge: null, span: at ? spanInBlock(at, h.block, unit) : null };
		}
		pressed = true;
		host?.setPointerCapture(e.pointerId);
		if (onpointer?.('down', h, e)) {
			gripped = cursor === 'grab' ? 'grabbing' : cursor;
			return;
		}
		if (h.area === 'ruler' || h.area === 'wave' || (h.area === 'row' && !h.span && !h.marker)) {
			seeking = true;
			onseek?.(Math.min(length, Math.max(0, h.t)));
		}
	}
	function onpointermove(e: PointerEvent): void {
		hover = point(e);
		if (!pressed) {
			onhover?.(hitAt(hover.x, hover.y), hover);
			return;
		}
		if (seeking) onseek?.(Math.min(length, Math.max(0, hit(e).t)));
		else if (onpointer?.('move', heldHit(e), e)) panHeld(e);
		else stopPan();
	}
	/** The press ended: let go of, or, on any other event, taken away by the browser. */
	function onpointerup(e: PointerEvent): void {
		if (!pressed) return;
		pressed = false;
		gripped = null;
		stopPan();
		if (host?.hasPointerCapture(e.pointerId)) host.releasePointerCapture(e.pointerId);
		if (seeking) seeking = false;
		else onpointer?.(e.type === 'pointerup' ? 'up' : 'cancel', heldHit(e), e);
	}

	// Every turn of the wheel over the strip is the strip's, so nothing around it scrolls. A zoom and a scroll start from
	// the stretch as it is drawn, so a scroll by whole pixels moves it by whole columns.
	function onwheel(e: WheelEvent): void {
		if (!known) return;
		e.preventDefault();
		away = true;
		if (e.ctrlKey || e.metaKey) {
			const at = axis.start + point(e).x * pixelSeconds;
			zoomBy(Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) * 0.01), at);
		} else {
			// The way it turns the further: a swipe is seldom straight down or straight across.
			const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
			view = panBy(shown, delta * pixelSeconds, length);
		}
	}

	function onkeydown(e: KeyboardEvent): void {
		if (!known || e.ctrlKey || e.metaKey || e.altKey) return;
		if (isKey(e, STRIP_KEYS.zoomIn)) zoomBy(1.5);
		else if (isKey(e, STRIP_KEYS.zoomOut)) zoomBy(1 / 1.5);
		else if (isKey(e, STRIP_KEYS.whole)) showWhole();
		else return;
		e.preventDefault();
		e.stopPropagation();
	}

	/** The smallest thing a time of this strip tells apart, in seconds: its base's unit. */
	const unitSeconds = $derived(base.num / base.den);
	/** The decimals the ruler's step is written to: a step of 0.2 s one, of 5 ms three. */
	const tickDecimals = $derived(clockDecimals(tickStep(shown, width) * 10));
	/** The stretch shown, to the decimals its length needs. */
	const shownClock = $derived(formatClockRange(shown.start, shown.end, unitSeconds));

	// A row of turns names its spans, and any row its blocks: the one under the pointer, or while the strip has the
	// focus the turn at the playhead, shown over the row, and the turn at the playhead said to a screen reader.
	let hover = $state<{ x: number; y: number } | null>(null);
	let focused = $state(false);
	/** How the pointer looks over what it is on: null for the page's own. */
	const cursor = $derived.by(() => {
		if (!hover || !known) return null;
		const h = hitAt(hover.x, hover.y);
		if (h.area === 'row' && h.block && closerOn(h.block, h.t)) return 'zoom-in';
		return grip?.(h) ?? null;
	});
	const turnRows = $derived(index.filter(({ row }) => row.turns));
	const stretch = (from: number, to: number): string =>
		formatClockRange(secondsOf(from, base), secondsOf(to, base), unitSeconds);
	const named = $derived.by(() => {
		if (hover) {
			const heard = heardAt(hover.x, hover.y);
			if (heard !== null) return { text: heard, top: RULER + waveLane + 4, x: hover.x };
			const h = hitAt(hover.x, hover.y, 0);
			if (h.area === 'row') {
				const at = index.find(({ row }) => row.id === h.row);
				if (at && h.block)
					return {
						text: `${blockLabel(h.block, at.row)} · ${stretch(h.block.start, h.block.end)}`,
						top: at.top,
						x: hover.x,
					};
				if (at?.row.turns && h.span?.label)
					return {
						text: `${h.span.label} · ${stretch(h.span.start, h.span.end)}`,
						top: at.top,
						x: hover.x,
					};
			}
		}
		if (!focused) return null;
		const unit = unitAt(playhead, base);
		for (const at of turnRows) {
			const span = spanAtTime(at, unit);
			if (span?.label)
				return {
					text: `${span.label} · ${stretch(span.start, span.end)}`,
					top: at.top,
					x: xOfSeconds(playhead),
				};
		}
		return null;
	});
	const speaking = $derived.by(() => {
		if (!focused) return '';
		const unit = unitAt(playhead, base);
		for (const at of turnRows) {
			const span = spanAtTime(at, unit);
			if (span?.label) return `${at.row.label}: ${span.label}`;
		}
		return '';
	});

	/** Whether a block's label holds `text`, 12 pixels tall, with 2 pixels each side. No character of one is under 5
	 *  pixels on average, so most that do not fit are not measured. */
	const holds = (room: number, text: string): boolean =>
		5 * text.length < room && textWidth(text, 12) + 4 <= room;
	/** Each block wide enough to carry its count, in words ("184 segments") or, where they do not fit, as the number
	 *  alone, as short as it reads (`shortCount`), where it is on the strip. */
	const blockLabels = $derived.by(() => {
		const out: {
			key: string;
			text: string;
			left: number;
			width: number;
			top: number;
			count: number;
		}[] = [];
		for (const block of viewed?.narrow.blocks ?? []) {
			const at = index[block.row];
			if (!at) continue;
			// On whole pixels, so its text is the same picture wherever a scroll puts it.
			const left = Math.round(Math.max(0, pixelOf(block.start)));
			const right = Math.round(
				Math.min(width, Math.max(pixelOf(block.end), pixelOf(block.start) + MIN_SPAN_PX)),
			);
			const text = [blockLabel(block, at.row), shortCount(block.count)].find((words) =>
				holds(right - left, words),
			);
			if (text === undefined) continue;
			out.push({
				key: `${at.row.id}:${block.first}`,
				text,
				left,
				width: right - left,
				top: at.top,
				count: block.count,
			});
		}
		return out;
	});

	/** The ruler's times that stand whole on it, clear of the label of the stretch shown at its right. */
	const tickLabels = $derived.by(() => {
		if (width <= 0 || !known) return [];
		// The label's own inset and padding, and as much again between it and a time.
		const room = zoomed ? width - textWidth(shownClock, 12) - 20 : width;
		return ticks(shown, width).flatMap((t) => {
			const [x, text] = [xOfSeconds(t), formatClockTo(t, tickDecimals)];
			const half = textWidth(text, 12) / 2;
			return x - half >= 0 && x + half <= room ? [{ t, x, text }] : [];
		});
	});
	const rowTops = $derived(new Map(index.map(({ top, row }) => [row.id, top])));

	// The holder's view is kept the stretch as it is drawn (held to the recording, to the zoom's bound and to whole
	// columns), so what it computes from its view (a zoom of its own, a handle's place) starts from what is seen.
	$effect(() => {
		if (!known || width <= 0) return;
		const held = untrack(() => view);
		if (held.start !== shown.start || held.end !== shown.end) view = shown;
	});
</script>

{#snippet lookPanel(floorDb: number)}
	{@const look = choice.look}
	<div class="flex flex-col gap-3">
		<div class="flex items-center gap-2">
			<span class="text-muted-foreground w-20 shrink-0 text-xs">Colour map</span>
			<Select
				size="sm"
				ariaLabel="Colour map"
				value={look.map}
				options={COLOUR_MAPS.map(({ id, label }) => ({ value: id, label }))}
				onValueChange={(map) => (choice.look = { ...look, map })}
			/>
		</div>
		<div class="flex items-center gap-2">
			<span class="text-muted-foreground w-20 shrink-0 text-xs">Darkest level</span>
			<Slider
				class="flex-1"
				min={floorDb}
				max={-LOOK_GAP_DB}
				step={1}
				value={look.floorDb}
				aria-label="Darkest level"
				aria-valuetext={`${look.floorDb} dB`}
				onValueChange={(level) =>
					(choice.look = {
						...look,
						floorDb: level,
						ceilingDb: Math.max(look.ceilingDb, level + LOOK_GAP_DB),
					})}
			/>
			<span class="text-muted-foreground w-12 shrink-0 text-right text-xs tabular-nums"
				>{look.floorDb} dB</span
			>
		</div>
		<div class="flex items-center gap-2">
			<span class="text-muted-foreground w-20 shrink-0 text-xs">Brightest level</span>
			<Slider
				class="flex-1"
				min={floorDb + LOOK_GAP_DB}
				max={0}
				step={1}
				value={look.ceilingDb}
				aria-label="Brightest level"
				aria-valuetext={`${look.ceilingDb} dB`}
				onValueChange={(level) =>
					(choice.look = {
						...look,
						ceilingDb: level,
						floorDb: Math.min(look.floorDb, level - LOOK_GAP_DB),
					})}
			/>
			<span class="text-muted-foreground w-12 shrink-0 text-right text-xs tabular-nums"
				>{look.ceilingDb} dB</span
			>
		</div>
		<div class="flex justify-end">
			<Button
				variant="ghost"
				size="sm"
				data-testid="spectrogram-look-reset"
				onclick={() => choice.reset()}>Reset</Button
			>
		</div>
	</div>
{/snippet}

<!-- The rows' names in a gutter of their own, which no row draws under, beside the time axis; there from the first
     frame, so the axis does not narrow under a pointer when the rows arrive. -->
<div class={['flex w-full', className]} style:height={`${height}px`}>
	<div class="relative shrink-0" style:width={`${GUTTER}px`} data-testid="strip-gutter">
		{#if specLane > 0}
			<div
				class="absolute right-1 left-0 flex flex-col items-start gap-0.5 px-1"
				style:top={`${RULER + waveLane + 2}px`}
			>
				<span class="text-muted-foreground truncate text-xs leading-4">Spectrogram</span>
				{#if choice.shown}
					<div class="flex items-center">
						{#if plan}
							<Popover.Root>
								<Popover.Trigger>
									{#snippet child({ props })}
										<Button
											{...props}
											variant="ghost"
											size="icon-sm"
											aria-label="Spectrogram contrast and colours"
											title="Spectrogram contrast and colours"
											data-testid="spectrogram-look"
										>
											<SlidersHorizontal class="size-4" />
										</Button>
									{/snippet}
								</Popover.Trigger>
								<Popover.Content
									class="w-80 p-3"
									aria-label="Spectrogram contrast and colours"
									data-testid="spectrogram-look-panel"
								>
									{@render lookPanel(plan.floorDb)}
								</Popover.Content>
							</Popover.Root>
						{/if}
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label="Hide the spectrogram"
							title="Hide the spectrogram"
							data-testid="spectrogram-hide"
							bind:ref={hideButton}
							onclick={() => showSpectrogram(false)}
						>
							<EyeOff class="size-4" />
						</Button>
					</div>
				{/if}
			</div>
		{/if}
		{#each rows as row (row.id)}
			<span
				class="text-muted-foreground absolute right-1 left-0 truncate px-1 text-xs leading-4"
				style:top={`${(rowTops.get(row.id) ?? 0) + 2}px`}
				title={row.label}
			>
				{row.label}
			</span>
		{/each}
	</div>
	<!-- One focusable group: its keys zoom, and every row it draws is listed for a screen reader as its label. -->
	<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
	<div
		bind:this={host}
		{@attach observeSize((w) => (width = w))}
		class="focus-visible:ring-ring relative h-full min-w-0 flex-1 touch-none outline-none select-none focus-visible:ring-2"
		role="group"
		aria-label={label}
		aria-roledescription="time line"
		tabindex="0"
		style:cursor={gripped ?? cursor}
		data-testid="time-strip"
		data-view={`${shown.start.toFixed(2)}-${shown.end.toFixed(2)}`}
		data-closest={closest ? 'true' : 'false'}
		data-from={shown.start}
		data-pixel-seconds={pixelSeconds}
		data-ready={known && drawable && (waveform !== null || wave === 0) ? 'true' : 'false'}
		data-spectrogram={specState}
		{onpointerdown}
		{onpointermove}
		{onpointerup}
		onpointerleave={() => {
			hover = null;
			onhover?.(null, { x: 0, y: 0 });
		}}
		onfocus={() => (focused = true)}
		onblur={() => (focused = false)}
		onpointercancel={onpointerup}
		onlostpointercapture={onpointerup}
		{onwheel}
		{onkeydown}
	>
		<canvas bind:this={canvas} class="absolute inset-0 h-full w-full" aria-hidden="true"></canvas>
		{#if failure}
			<!-- Its own presses are not the strip's: Try again asks for the app's device, and seeks nothing. -->
			<div
				class="absolute inset-x-2 top-5 flex items-center gap-2"
				role="presentation"
				onpointerdown={(e) => e.stopPropagation()}
			>
				<p class="text-muted-foreground text-xs" role="status">{failure}.</p>
				<Button
					variant="secondary"
					size="sm"
					onclick={() => {
						renderer?.retry();
						focus();
					}}>Try again</Button
				>
			</div>
		{/if}
		<!-- The ruler's times. -->
		<div
			class="pointer-events-none absolute inset-x-0 top-0"
			style:height={`${RULER}px`}
			aria-hidden="true"
		>
			{#each tickLabels as { t, x, text } (t)}
				<span
					class="text-muted-foreground absolute top-0 -translate-x-1/2 text-xs tabular-nums"
					style:left={`${x}px`}
					data-testid="strip-tick">{text}</span
				>
			{/each}
		</div>
		{#if waveLane > 0 && waveNote}
			<p
				class="text-muted-foreground pointer-events-none absolute inset-x-2 text-xs"
				style:top={`${RULER + waveLane / 2 - 8}px`}
				data-testid="wave-note"
			>
				{waveNote}
			</p>
		{/if}
		{#if specLane > 0 && !choice.shown}
			<!-- Its own press is not the strip's: it shows the lane, and seeks nothing. -->
			<div
				class="absolute inset-x-2 flex items-center gap-2"
				style:top={`${RULER + waveLane}px`}
				style:height={`${specLane}px`}
				role="presentation"
				onpointerdown={(e) => e.stopPropagation()}
			>
				<Button
					variant="link"
					size="xs"
					data-testid="spectrogram-show"
					bind:ref={showButton}
					onclick={() => showSpectrogram(true)}
				>
					<Eye class="size-3" />Show the spectrogram
				</Button>
			</div>
		{:else if specLane > 0 && spectrogramNote}
			<p
				class="text-muted-foreground pointer-events-none absolute inset-x-2 text-xs"
				style:top={`${RULER + waveLane + specLane / 2 - 8}px`}
				data-testid="spectrogram-note"
			>
				{spectrogramNote}
			</p>
		{:else if plan && tileReading}
			<!-- The view shows a coarser level while the one it draws is decoded, which can take seconds. -->
			<span
				class="bg-background/80 text-muted-foreground pointer-events-none absolute right-1 rounded-xs px-1 text-xs"
				style:top={`${RULER + waveLane + 2}px`}
				data-testid="spectrogram-reading"
			>
				Reading finer detail…
			</span>
		{/if}
		<!-- The lane's pitch scale, at its left edge over what it names. -->
		{#each pitchMarks as mark, i (mark.label)}
			<span
				class={[
					'bg-background/70 text-muted-foreground pointer-events-none absolute left-0.5 rounded-sm px-0.5 text-xs leading-3 tabular-nums',
					i === 0 ? '-translate-y-full' : i === pitchMarks.length - 1 ? '' : '-translate-y-1/2',
				]}
				style:top={`${mark.top}px`}
				aria-hidden="true"
				data-testid="spectrogram-pitch"
			>
				{mark.label}
			</span>
		{/each}
		<!-- A block wide enough says how many spans it stands for; a press on it zooms to them. -->
		{#each blockLabels as block (block.key)}
			<span
				class="text-foreground pointer-events-none absolute overflow-hidden text-center text-xs leading-4 whitespace-nowrap tabular-nums"
				style:left={`${block.left}px`}
				style:width={`${block.width}px`}
				style:top={`${block.top + 3}px`}
				data-testid="strip-block"
				data-count={block.count}
			>
				{block.text}
			</span>
		{/each}
		{@render overlay?.({ view: shown, width, top: (row) => rowTops.get(row) ?? 0 })}
		{#if named}
			<span
				class="bg-popover text-popover-foreground border-border pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full rounded-xs border px-1.5 py-0.5 text-xs whitespace-nowrap tabular-nums shadow-sm"
				style:left={`${Math.min(width - 60, Math.max(60, named.x))}px`}
				style:top={`${named.top}px`}
				aria-hidden="true"
				data-testid="strip-named"
			>
				{named.text}
			</span>
		{/if}
		{#if zoomed}
			<span
				class="bg-background/80 text-muted-foreground pointer-events-none absolute top-0 right-1 rounded-xs px-1 text-xs tabular-nums"
				data-testid="strip-zoom"
			>
				{shownClock}
			</span>
		{/if}
		<!-- What the canvas draws, for a reader that cannot see it: the stretch shown and each row with what it holds. -->
		<div class="sr-only" data-testid="strip-summary">
			<p>{shownClock.replace('–', ' to ')} shown{closest ? ', the closest zoom' : ''}</p>
			<p aria-live="polite" data-testid="strip-speaking">{speaking}</p>
			<ul>
				{#each rows as row (row.id)}
					{@const crowded = denseRows.has(row.id)}
					{@const runsOf = merged.get(row.id)}
					<li
						data-row={row.id}
						data-spans={row.spans.length}
						data-markers={row.markers?.length ?? 0}
						data-dense={crowded ? 'true' : 'false'}
						data-merged={runsOf?.spans ?? 0}
					>
						{row.name ?? row.label}: {contents(row)}{runsOf &&
						runsOf.blocks > 0
							? `, ${runsOf.spans.toLocaleString('en-US')} merged in ${runsOf.blocks.toLocaleString('en-US')} block${runsOf.blocks === 1 ? '' : 's'} at this zoom (zoom in to part them)`
							: ''}{crowded ? ', drawn as how many there are along the view' : ''}
					</li>
				{/each}
			</ul>
		</div>
		{#if meter && drawable}
			<!-- Top right, over the ruler: the zoomed stretch's label moves left of it while it is shown. -->
			<!-- The panel is kept within the page's content, beside the canvas the strip is part of, never under the sidebar. -->
			<PerfReadout
				{meter}
				within={host?.closest('#main-content') ?? null}
				class={`absolute top-0 z-20 ${zoomed ? 'right-24' : 'right-1'}`}
			/>
		{/if}
	</div>
</div>
