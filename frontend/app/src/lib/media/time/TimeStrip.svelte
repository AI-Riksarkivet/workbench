<script lang="ts">
	// A recording's time strip: a ruler, its waveform and rows of spans and markers (speakers, segments, a labeling
	// layer's regions, a track's keyframes), all on one time axis, drawn with WebGPU (`strip-renderer.ts`,
	// `docs/design/renderer.md` §5.1, §5.3). Shared by the dataset's player, where it is read-only, and the labeling
	// canvas, which takes its pointer through `onpointer`.
	//
	// The view zooms and scrolls: Ctrl or Cmd with the wheel (a trackpad's pinch is the same event) zooms about the
	// pointer, Shift with the wheel or a sideways swipe scrolls, and on the focused strip + and − zoom about the playhead
	// and 0 shows the whole recording. The zoom goes on to where one unit of the strip's times (a sample, a frame) is
	// `UNIT_PIXELS` wide (`axis.ts` `shortestSpan`); past two pixels a bucket the waveform is drawn as steps. A press on
	// the ruler or the waveform seeks, unless `onpointer` takes it; a press on a block of merged spans zooms to it, the
	// block in the middle of the view, or where that changes nothing takes the span of it nearest the pointer. While
	// playing, the view follows the playhead. A holder with zoom controls of its own calls `zoomBy` and reads
	// `closest`, so every zoom stops at the same bound and says so.
	//
	// What is drawn is the view placed on the recording's own grid of pixel columns (`axis.ts`): `shown`, which the
	// ruler, the overlay and every hit test read. The GPU keeps the rows; a view writes the axis and the few instances
	// that stand for what it shows too narrow to draw, and a playing frame writes the playhead alone.
	import { onMount, untrack, type Snippet } from 'svelte';
	import { devicePixelRatio } from 'svelte/reactivity/window';
	import { appearance } from '@riksarkivet/ui/appearance';
	import { Button } from '@riksarkivet/ui/button';
	import { themeRgba } from '#lib/gpu/theme-colours.svelte.ts';
	import { perfMeter } from '#lib/gpu/perf.ts';
	import PerfReadout from '#lib/gpu/PerfReadout.svelte';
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
	import { words } from '#lib/gpu/core/words.ts';
	import { StripRenderer, type AxisUniform, type CountsRow } from './strip-renderer.ts';
	import { clockDecimals, formatClockRange, formatClockTo } from './timeline.ts';
	import { MICROSECONDS, secondsOf, unitAt, type TimeBase } from './time-base.ts';
	import {
		blockLabel,
		counted,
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
		type Instances,
		type StripColours,
		type StripHit,
		type StripRow,
	} from './strip.ts';
	import { clampView, follow, panBy, wholeView, zoomAt, type TimeView } from './view.ts';
	import type { Waveform } from './waveform/peaks.ts';

	let {
		duration,
		currentTime,
		view = $bindable(wholeView(0)),
		closest = $bindable(false),
		base = MICROSECONDS,
		waveform,
		waveNote = null,
		waveHeight = WAVE,
		rows = [],
		selected = [],
		playing = false,
		clock,
		ticker,
		onseek,
		onpointer,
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
		/** What the rows' times are whole numbers of (`time-base.ts`): the item's samples or frames. */
		base?: TimeBase;
		/** The waveform, once read; null while it is read or when there is none. */
		waveform: Waveform | null;
		/** What to say in the waveform's lane instead of drawing it (loading, no sound, a failure), or null. */
		waveNote?: string | null;
		/** The waveform lane's height in pixels; 0 draws none. */
		waveHeight?: number;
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
		 *  the pointer. */
		onpointer?: (
			kind: 'down' | 'move' | 'up',
			hit: StripHit,
			event: PointerEvent,
		) => boolean | void;
		label?: string;
		/** Drawn over the strip, inside its box: the caller's DOM over the canvas (a region's handles, its class). `view`
		 *  is the stretch as it is drawn. */
		overlay?: Snippet<[{ view: TimeView; width: number; top: (row: string) => number }]>;
		class?: string;
	} = $props();

	let host = $state<HTMLDivElement | null>(null);
	let canvas = $state<HTMLCanvasElement | null>(null);
	/** The width of the rows' names, beside the axis: the spans start at its right, so a name never covers one. */
	const GUTTER = 68;
	let width = $state(0);
	let renderer: StripRenderer | null = null;
	/** Whether the renderer is set up on the device: false before, and from a loss of the device to its restore. */
	let drawable = $state(false);
	let failure = $state<string | null>(null);
	let colours = $state.raw<StripColours | null>(null);
	/** The performance readout's meter, only while `perf=1` is on (`#lib/gpu/perf.ts`); null costs a check a frame. */
	const meter = perfMeter('time strip', { rebuilds: true });

	const wave = $derived(waveHeight);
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
		});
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
		renderer?.setWaveform(wave > 0 ? waveform : null);
		renderer?.requestFrame();
	});

	// The element's time; while it plays, the time read on each tick of the follow loop below, so the element's own
	// time updates (a few a second) draw nothing the ticks do not.
	let ticked = $state<number | null>(null);
	const playhead = $derived(playing && ticked !== null ? ticked : currentTime);

	// ── the axis ──
	/** What the waveform's buckets are counted in; null where the strip draws none, and the columns are the view's. */
	const grid = $derived(
		wave > 0 && waveform && waveform.audio
			? { sampleRate: waveform.sampleRate, samplesPerBucket: waveform.samplesPerBucket }
			: null,
	);
	const dpr = $derived(devicePixelRatio.current ?? 1);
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
			waveHeight: wave,
			tickPhase: phase - Math.floor(phase),
			tickScale: axis.columnSeconds / step,
			densityScale: countColumns / Math.max(1, width),
			selected,
			wave: colours.wave,
			waveRms: colours.waveRms,
			waveCut: colours.waveCut,
			baseline: colours.baseline,
			tick: colours.tick,
			selection: colours.selection,
		};
	});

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
		});
		if (!drew) meter?.withdraw();
		else if (meter && unmarked !== null && unmarked.audio) {
			unmarked = null;
			meter.atSubmit((at) => performance.mark('workbench.waveform drawn', { startTime: at }));
		}
	}

	// Drawn again whenever what it shows changes: its instances, the axis, the playhead, the size. Several
	// changes in one frame (a tick, the element's time, a row) are one draw, at the next animation frame
	// (the surface's scheduler, `#lib/gpu/core/surface.ts`), which also draws once the device is set up.
	$effect(() => {
		void [packed, viewed, ranges, axisUniform, playheadWords, width, height];
		renderer?.requestFrame();
	});

	/** Every frame the strip draws, which while this runs is every frame the display shows: the beat a strip with no
	 *  ticker of its own is paced by (`draw`). */
	const everyFrame = (tick: () => void): (() => void) => {
		beat = tick;
		renderer?.requestFrame();
		return () => (beat = null);
	};

	// While it plays the playhead is read on each tick, and the view moves on when the playhead leaves it.
	$effect(() => {
		if (!playing || !clock) {
			ticked = null;
			return;
		}
		const read = clock;
		return (ticker ?? everyFrame)(() => {
			const t = read();
			ticked = t;
			const next = follow(shown, t, length, 0.05);
			if (next !== shown) view = next;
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

	/** Zoom by `factor` (above 1 closer) about the moment `at`, the playhead by default, no closer than the strip
	 *  shows (`shortest`): the one zoom the strip's keys, its wheel and its holder's own controls all take. */
	/** Brings `t` into view where it is not, at the zoom the view has. The strip's own length bounds it, which is
	 *  known from the waveform before the media element has read its own. */
	export function reveal(t: number): void {
		if (known && (t < shown.start || t > shown.end)) view = follow(shown, t, length);
	}

	/** Shows the whole recording. */
	export function showWhole(): void {
		if (known) view = wholeView(length);
	}

	export function zoomBy(factor: number, at: number = playhead): void {
		if (known) view = zoomAt(shown, at, factor, length, shortest);
	}

	// Whether this is the closest the strip shows, told to its holder (`closest`).
	$effect(() => {
		closest = known && width > 0 && closestOf(axis, width, grid, shortest);
	});

	/** A block's own stretch in the middle of the view, a twentieth of it clear on each side (the shortest the strip
	 *  shows, where the block is shorter than that): its spans drawn apart, or in smaller blocks. Null where that is no
	 *  closer than the view already is: the block cannot be parted (spans of no length, or at one moment). */
	function closerOn(block: Block): TimeView | null {
		const start = secondsOf(block.start, base);
		const end = secondsOf(block.end, base);
		const span = Math.max((end - start) * 1.1, shortest);
		const from = (start + end) / 2 - span / 2;
		const next = clampView({ start: from, end: from + span }, length, shortest);
		// Closer by a device column at the least: a view the bound rounds back to the same columns is no zoom.
		return next.end - next.start < shown.end - shown.start - axis.columnSeconds ? next : null;
	}

	let seeking = false;
	let pressed = false;
	function onpointerdown(e: PointerEvent): void {
		if (!known || e.button !== 0) return;
		let h = hit(e);
		if (h.area === 'row' && h.block) {
			const closer = closerOn(h.block);
			if (closer) {
				view = closer;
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
		if (onpointer?.('down', h, e)) return;
		if (h.area === 'ruler' || h.area === 'wave' || (h.area === 'row' && !h.span && !h.marker)) {
			seeking = true;
			onseek?.(Math.min(length, Math.max(0, h.t)));
		}
	}
	function onpointermove(e: PointerEvent): void {
		hover = point(e);
		if (!pressed) return;
		const h = hit(e);
		if (seeking) onseek?.(Math.min(length, Math.max(0, h.t)));
		else onpointer?.('move', h, e);
	}
	function onpointerup(e: PointerEvent): void {
		if (!pressed) return;
		pressed = false;
		if (host?.hasPointerCapture(e.pointerId)) host.releasePointerCapture(e.pointerId);
		if (seeking) seeking = false;
		else onpointer?.('up', hit(e), e);
	}

	// A zoom and a scroll start from the stretch as it is drawn, so a scroll by whole pixels moves it by whole columns.
	function onwheel(e: WheelEvent): void {
		if (!known) return;
		const { x } = point(e);
		const at = axis.start + x * pixelSeconds;
		if (e.ctrlKey || e.metaKey) {
			e.preventDefault();
			zoomBy(Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) * 0.01), at);
		} else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
			e.preventDefault();
			const delta = e.shiftKey && e.deltaX === 0 ? e.deltaY : e.deltaX;
			view = panBy(shown, delta * pixelSeconds, length);
		}
	}

	function onkeydown(e: KeyboardEvent): void {
		if (!known || e.ctrlKey || e.metaKey || e.altKey) return;
		if (e.key === '+' || e.key === '=') zoomBy(1.5);
		else if (e.key === '-' || e.key === '_') zoomBy(1 / 1.5);
		else if (e.key === '0') showWhole();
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
	const turnRows = $derived(index.filter(({ row }) => row.turns));
	const stretch = (from: number, to: number): string =>
		formatClockRange(secondsOf(from, base), secondsOf(to, base), unitSeconds);
	const named = $derived.by(() => {
		if (hover) {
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

	/** The least width a block's count is written in words inside it; a narrower one carries the bare number, as short
	 *  as it reads (`shortCount`), down to the width that number takes at the label's 10 pixels a line. */
	const BLOCK_LABEL_PX = 72;
	const shortWidth = (text: string): number => 6 * text.length + 4;
	/** Each block wide enough to carry its count, where it is on the strip. */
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
			const short = shortCount(block.count);
			if (right - left < shortWidth(short)) continue;
			out.push({
				key: `${at.row.id}:${block.first}`,
				text: right - left < BLOCK_LABEL_PX ? short : blockLabel(block, at.row),
				left,
				width: right - left,
				top: at.top,
				count: block.count,
			});
		}
		return out;
	});

	const tickLabels = $derived(width > 0 && known ? ticks(shown, width) : []);
	const rowTops = $derived(new Map(index.map(({ top, row }) => [row.id, top])));
	const zoomed = $derived(known && shown.end - shown.start < length - axis.columnSeconds);

	// The holder's view is kept the stretch as it is drawn (held to the recording, to the zoom's bound and to whole
	// columns), so what it computes from its view (a zoom of its own, a handle's place) starts from what is seen.
	$effect(() => {
		if (!known || width <= 0) return;
		const held = untrack(() => view);
		if (held.start !== shown.start || held.end !== shown.end) view = shown;
	});
</script>

<!-- The rows' names in a gutter of their own, which no row draws under, beside the time axis; there from the first
     frame, so the axis does not narrow under a pointer when the rows arrive. -->
<div class={['flex w-full', className]} style:height={`${height}px`}>
	<div class="relative shrink-0" style:width={`${GUTTER}px`} data-testid="strip-gutter">
		{#each rows as row (row.id)}
			<span
				class="text-muted-foreground absolute right-1 left-0 truncate px-1 text-[10px] leading-4"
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
		bind:clientWidth={width}
		class="focus-visible:ring-ring relative h-full min-w-0 flex-1 touch-none outline-none select-none focus-visible:ring-2"
		role="group"
		aria-label={label}
		aria-roledescription="time line"
		tabindex="0"
		data-testid="time-strip"
		data-view={`${shown.start.toFixed(2)}-${shown.end.toFixed(2)}`}
		data-closest={closest ? 'true' : 'false'}
		data-from={shown.start}
		data-pixel-seconds={pixelSeconds}
		data-ready={known && drawable && (waveform !== null || wave === 0) ? 'true' : 'false'}
		{onpointerdown}
		{onpointermove}
		{onpointerup}
		onpointerleave={() => (hover = null)}
		onfocus={() => (focused = true)}
		onblur={() => (focused = false)}
		onpointercancel={onpointerup}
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
				<p class="text-muted-foreground text-xs" role="status">
					{failure}: the time line draws with WebGPU.
				</p>
				<Button variant="outline" size="sm" onclick={() => renderer?.retry()}>Try again</Button>
			</div>
		{/if}
		<!-- The ruler's times. -->
		<div
			class="pointer-events-none absolute inset-x-0 top-0"
			style:height={`${RULER}px`}
			aria-hidden="true"
		>
			{#each tickLabels as t (t)}
				{@const x = xOfSeconds(t)}
				<!-- Kept inside the strip at its ends, and clear of the zoomed stretch's label at the top right. -->
				{#if x > 14 && x < width - (zoomed ? 6 * shownClock.length + 30 : 14)}
					<span
						class="text-muted-foreground absolute top-0 -translate-x-1/2 text-[10px] tabular-nums"
						style:left={`${x}px`}>{formatClockTo(t, tickDecimals)}</span
					>
				{/if}
			{/each}
		</div>
		{#if wave > 0 && waveNote}
			<p
				class="text-muted-foreground pointer-events-none absolute inset-x-2 text-xs"
				style:top={`${RULER + wave / 2 - 8}px`}
				data-testid="wave-note"
			>
				{waveNote}
			</p>
		{/if}
		<!-- A block wide enough says how many spans it stands for; a press on it zooms to them. -->
		{#each blockLabels as block (block.key)}
			<span
				class="text-foreground pointer-events-none absolute overflow-hidden text-center text-[10px] leading-4 whitespace-nowrap tabular-nums"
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
				class="bg-popover text-popover-foreground border-border pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full rounded border px-1.5 py-0.5 text-[11px] whitespace-nowrap tabular-nums shadow-sm"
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
				class="bg-background/80 text-muted-foreground pointer-events-none absolute top-0 right-1 rounded px-1 text-[10px] tabular-nums"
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
						{row.label || row.id}: {counted(row.spans.length, row)}{runsOf &&
						runsOf.blocks > 0
							? `, ${runsOf.spans.toLocaleString('en-US')} merged in ${runsOf.blocks.toLocaleString('en-US')} block${runsOf.blocks === 1 ? '' : 's'} at this zoom (zoom in to part them)`
							: ''}{row.markers?.length
							? `, ${row.markers.length.toLocaleString('en-US')} keyframe${row.markers.length === 1 ? '' : 's'}`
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
