/**
 * What a recording's time strip draws, as data (`docs/design/renderer.md` §5.3). The strip (`TimeStrip.svelte`) is a
 * ruler, the waveform and any number of rows of spans and markers (speakers, segments, a labeling layer's regions, a
 * track's keyframes) on one axis (`axis.ts`). A span's ends and a marker's moment are **whole units of the strip's
 * time base** (`time-base.ts`: a sample, a frame), never seconds.
 *
 * This module lays the rows out, packs them into the instances the GPU keeps (`packRows`, uploaded when a row changes,
 * never for a view), finds which of them a view can show (`rangesIn`), finds what is too narrow to draw as it is at a zoom (`narrowRuns`: runs merged into blocks, and
 * lone short spans kept visible) and which of those a view shows (`narrowIn`), counts a crowded lane's marks a column (`columnCounts`) and says what a pointer is
 * over (`hitTest`). Pure apart from the colours, which the caller resolves.
 */
import type { TimeView } from './view.ts';

export type Rgba = readonly [number, number, number, number];

/** A stretch on a row, from unit `start` to unit `end`. */
export interface StripSpan {
	key: string;
	start: number;
	end: number;
	/** Its own fill; none fills it with the strip's part tones, alternating with its neighbours on the row, so spans end
	 *  to end (a document's parts) stay told apart with no line between them. */
	colour?: Rgba;
	label?: string;
	/** Drawn as an outline only: a stretch nobody marked yet (an unlabelled region) reads as unfinished. */
	hollow?: boolean;
	/** What selects it: a whole number the strip is told in `selected` (a region's row index). Without one it is
	 *  never drawn selected. */
	pick?: number;
}

/** A moment on a row: a track's keyframe, at unit `t`. */
export interface StripMarker {
	key: string;
	t: number;
	colour: Rgba;
	/** Drawn as a thin tick rather than a diamond: one of many keyframes on a lane that stands for several tracks. */
	tick?: boolean;
	/** What selects it, as a span's: a track's keyframes share their track's. */
	pick?: number;
}

export interface StripRow {
	id: string;
	label: string;
	/** What it is called where it is only told of, for a row whose label does not say: the second line of a lane. */
	name?: string;
	height: number;
	spans: readonly StripSpan[];
	markers?: readonly StripMarker[];
	/** Each span's ends drawn in its own colour: a labeling layer's regions, whose ends are taken and dragged. Without it
	 *  a span is its fill alone, and only the selected one (or a hollow one) is outlined. */
	edges?: boolean;
	/** A row of turns, who speaks when: each span drawn solid in its own colour (which stands at 3:1 against the panel,
	 *  where a tint would not), a pixel of the panel left between neighbours so two turns that meet stay two, and each
	 *  span's label named on hover and for the span at the playhead (`TimeStrip.svelte`). */
	turns?: boolean;
	/** What one of its spans is called in a block's count ("12 regions"): singular and plural. Stretches by default. */
	noun?: readonly [string, string];
	/** What one of its markers is called: a moment by default. */
	markerNoun?: readonly [string, string];
}

export const RULER = 18;
/** The waveform lane's height when a strip names none. */
export const WAVE = 64;

/** Each row's top, from the strip's top: the ruler, the waveform (`wave` pixels tall, 0 for none), then the rows. */
export function layout(rows: readonly StripRow[], wave: number): { top: number; row: StripRow }[] {
	let top = RULER + wave;
	return rows.map((row) => {
		const at = { top, row };
		top += row.height;
		return at;
	});
}

export const stripHeight = (rows: readonly StripRow[], wave: number): number =>
	RULER + wave + rows.reduce((h, r) => h + r.height, 0);

/** The steps a clock reads well in, in seconds. */
const STEPS = [
	...[1e-6, 1e-5, 1e-4, 1e-3, 1e-2].flatMap((s) => [s, 2 * s, 5 * s]),
	0.1,
	0.2,
	0.5,
	1,
	2,
	5,
	10,
	15,
	30,
	60,
	120,
	300,
	600,
	900,
	1800,
	3600,
];

/** The ruler's step for a view: the smallest of `STEPS` whose ticks are at least `minPx` apart. */
export function tickStep(view: TimeView, width: number, minPx = 72): number {
	const span = view.end - view.start;
	return STEPS.find((s) => (s / span) * width >= minPx) ?? 3600;
}

/** The ruler's ticks, in seconds. */
export function ticks(view: TimeView, width: number, minPx = 72): number[] {
	const step = tickStep(view, width, minPx);
	const out: number[] = [];
	for (let t = Math.ceil(view.start / step) * step; t <= view.end + 1e-9; t += step)
		out.push(Number(t.toFixed(6)));
	return out;
}

/** The palette a strip draws with, each a theme token resolved to RGBA. */
export interface StripColours {
	/** The waveform's peaks, and its RMS drawn over them. */
	wave: Rgba;
	waveRms: Rgba;
	waveCut: Rgba;
	/** The waveform's zero line, which is all silence draws. */
	baseline: Rgba;
	lane: Rgba;
	tick: Rgba;
	playhead: Rgba;
	selection: Rgba;
	/** A block of merged spans, and a crowded lane's marks drawn as a count a column. */
	block: Rgba;
	density: Rgba;
	/** The two fills a row's spans without a colour of their own alternate between. */
	parts: readonly [Rgba, Rgba];
}

/** What a document's parts on the strip are, by what they hold: the lines the transcript shows, or stretches. */
export const partsLabel = (parts: readonly { text?: string | null }[]): string =>
	parts.some((p) => (p.text ?? '').trim() !== '') ? 'Transcript' : 'Segments';

/** A row as the strip searches it: its spans and its markers in time order, as numbers. */
export interface RowIndex {
	row: StripRow;
	top: number;
	/** Each span's ends, by start; `order[i]` is where span `i` of these stands in `row.spans`. A span whose end is
	 *  before its start is held as ending where it starts. */
	starts: Float64Array;
	ends: Float64Array;
	order: Uint32Array;
	/** The furthest end among spans 0..i: no span at or before `i` runs past `reach[i]`, so a search for what covers
	 *  a moment walks back only while this is past it, however many spans overlap. */
	reach: Float64Array;
	/** Each marker's moment, in order; `markOrder[i]` is where marker `i` of these stands in `row.markers`. */
	marks: Float64Array;
	markOrder: Uint32Array;
}

/** The numbers 0..n-1 ordered by `key`, as they stand when the keys already rise (a document's parts do). */
function ordered(n: number, key: (i: number) => number): Uint32Array {
	const order = new Uint32Array(n);
	let rising = true;
	for (let i = 0; i < n; i += 1) {
		order[i] = i;
		if (i > 0 && key(i) < key(i - 1)) rising = false;
	}
	if (!rising) order.sort((a, b) => key(a) - key(b) || a - b);
	return order;
}

/** Every row laid out and in time order. */
export function indexRows(rows: readonly StripRow[], wave: number): RowIndex[] {
	return layout(rows, wave).map(({ top, row }) => {
		const spans = row.spans;
		const order = ordered(spans.length, (i) => spans[i]?.start ?? 0);
		const starts = new Float64Array(spans.length);
		const ends = new Float64Array(spans.length);
		const reach = new Float64Array(spans.length);
		let furthest = Number.NEGATIVE_INFINITY;
		for (let i = 0; i < order.length; i += 1) {
			const span = spans[order[i] ?? 0];
			const start = span?.start ?? 0;
			starts[i] = start;
			ends[i] = Math.max(start, span?.end ?? 0);
			furthest = Math.max(furthest, ends[i] ?? 0);
			reach[i] = furthest;
		}
		const markers = row.markers ?? [];
		const markOrder = ordered(markers.length, (i) => markers[i]?.t ?? 0);
		const marks = new Float64Array(markers.length);
		for (let i = 0; i < markOrder.length; i += 1) marks[i] = markers[markOrder[i] ?? 0]?.t ?? 0;
		return { row, top, starts, ends, order, reach, marks, markOrder };
	});
}

/** The first place in rising `values` whose value is at least `at`. */
export function lowerBound(values: Float64Array, at: number): number {
	let lo = 0;
	let hi = values.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if ((values[mid] ?? 0) < at) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/** 32-bit words in one instance (`strip.pipeline.ts` `Instance`): a start and an end as two words each, top and
 *  bottom in CSS pixels, a colour, what it is, and what selects it. */
export const INSTANCE_WORDS = 9;

/** What an instance is (the low byte of its eighth word), and its flags (the next byte). The row it is on, counted
 *  from the strip's first, is the byte after: read only to find a row drawn as counts, which is one of the first
 *  `DENSE_ROWS`, so every row from the 255th on shares the last value and loses nothing. The shaders read the same
 *  numbers (`strip-marks.*.wgsl`). */
export const KIND = {
	span: 0,
	diamond: 1,
	tick: 2,
	rule: 3,
	block: 4,
	playhead: 5,
	density: 6,
} as const;
const FLAG = {
	hollow: 1,
	edges: 2,
	turn: 4,
	tint: 8,
	/** Drawn at any width, never narrower than `MIN_SPAN_PX` about its middle: a block, or a lone short span. Without
	 *  it a span narrower than `NARROW_PX` is not drawn from its own instance. */
	forced: 16,
} as const;
/** The pick of an instance nothing selects. */
export const NO_PICK = 0xffff_ffff;

/** Spans narrower than this many CSS pixels are drawn as blocks, or one alone at `MIN_SPAN_PX` at the least. */
export const NARROW_PX = 4;
export const MIN_SPAN_PX = 1.5;
/** Marks in view on one lane past which the lane draws a count a column instead (Rerun's cap a row, which its source
 *  calls arbitrary: `docs/design/renderer.md` §5.3). */
export const DENSE_MARKS = 10_000;
/** The rows whose marks can be drawn as a count: the strip's first 16, each a bit of the axis's `dense` word and a row
 *  of the counts' texture. A row after them draws every mark it holds as its own instance, however many are in view:
 *  the strips there are put a track's keyframes on one of their first rows (`TemporalCanvas.svelte`'s objects lane),
 *  and sixteen rows of counts are what keeps the strip's textures under 3 MB with the largest waveform (`COUNTS_BYTES`). */
export const DENSE_ROWS = 16;
/** Columns of the counts' texture: one a CSS pixel of a strip up to this wide, fewer and wider past it. */
export const DENSITY_COLUMNS = 4096;
/** The counts' texture in bytes once a row is first drawn as counts (one byte a column, `r8uint`); a texel until then. */
export const COUNTS_BYTES = DENSITY_COLUMNS * DENSE_ROWS;

/** Instances, as the words the GPU holds. */
export interface Instances {
	words: Uint32Array;
	count: number;
	/** Where each row's spans begin among the instances: span `i` in time order of row `r` is instance
	 *  `spansAt[r] + i`. */
	spansAt: number[];
}

const byte = (v: number): number => Math.max(0, Math.min(255, Math.round(v * 255)));
const colourWord = (c: Rgba): number =>
	(byte(c[0]) | (byte(c[1]) << 8) | (byte(c[2]) << 16) | (byte(c[3]) << 24)) >>> 0;

/** Writes one instance at `at` (counted in instances). */
function put(
	words: Uint32Array,
	floats: Float32Array,
	at: number,
	t0: number,
	t1: number,
	y0: number,
	y1: number,
	colour: number,
	kind: number,
	pick: number,
): void {
	const o = at * INSTANCE_WORDS;
	const a = Math.max(0, Math.floor(t0));
	const b = Math.max(0, Math.floor(t1));
	words[o] = a % 4_294_967_296;
	words[o + 1] = Math.floor(a / 4_294_967_296);
	words[o + 2] = b % 4_294_967_296;
	words[o + 3] = Math.floor(b / 4_294_967_296);
	floats[o + 4] = y0;
	floats[o + 5] = y1;
	words[o + 6] = colour;
	words[o + 7] = kind;
	words[o + 8] = pick >>> 0;
}

const kindWord = (kind: number, flags: number, row: number): number =>
	(kind | (flags << 8) | (Math.min(255, row) << 16)) >>> 0;

/** Every row as instances, back to front: per row its rule, its spans in time order, then its markers in time
 *  order. Held by the GPU while the rows stay as they are, whatever the view. */
export function packRows(index: readonly RowIndex[], colours: StripColours): Instances {
	let count = 0;
	for (const { starts, marks } of index) count += 1 + starts.length + marks.length;
	const words = new Uint32Array(count * INSTANCE_WORDS);
	const floats = new Float32Array(words.buffer);
	const spansAt: number[] = [];
	let at = 0;
	index.forEach(({ row, top, starts, ends, order, marks, markOrder }, r) => {
		put(
			words,
			floats,
			at++,
			0,
			0,
			top + row.height - 1,
			top + row.height,
			colourWord(colours.lane),
			kindWord(KIND.rule, 0, r),
			NO_PICK,
		);
		spansAt.push(at);
		const rowFlags = (row.edges ? FLAG.edges : 0) | (row.turns ? FLAG.turn : 0);
		for (let i = 0; i < order.length; i += 1) {
			const original = order[i] ?? 0;
			const span = row.spans[original];
			const fill = span?.colour ?? colours.parts[original % 2] ?? colours.parts[0];
			const flags =
				rowFlags | (span?.hollow ? FLAG.hollow : 0) | (span?.colour && !row.turns ? FLAG.tint : 0);
			put(
				words,
				floats,
				at++,
				starts[i] ?? 0,
				ends[i] ?? 0,
				top + 2,
				top + row.height - 3,
				colourWord(fill),
				kindWord(KIND.span, flags, r),
				span?.pick ?? NO_PICK,
			);
		}
		for (let i = 0; i < markOrder.length; i += 1) {
			const marker = row.markers?.[markOrder[i] ?? 0];
			put(
				words,
				floats,
				at++,
				marks[i] ?? 0,
				marks[i] ?? 0,
				top,
				top + row.height,
				colourWord(marker?.colour ?? colours.tick),
				kindWord(marker?.tick ? KIND.tick : KIND.diamond, 0, r),
				marker?.pick ?? NO_PICK,
			);
		}
	});
	return { words, count: at, spansAt };
}

/** Stretches of instances fewer than this apart are drawn as one: a draw call costs more than the few instances
 *  between two stretches that fall outside the view. */
const JOIN = 64;

/**
 * The stretches of `rows`' instances (`packRows`) that a view over the units `[from, to]` can show, as (first, count)
 * pairs in order: every row's rule, its spans from the first that reaches the view to the last that begins in it, and
 * its markers within `markReach` units of the view (a diamond is drawn either side of its moment). Two binary searches
 * a row, so a view of a row of any length gives the GPU what it shows and not the rest.
 */
export function rangesIn(
	index: readonly RowIndex[],
	rows: Instances,
	from: number,
	to: number,
	markReach: number,
): number[] {
	const out: number[] = [];
	const push = (first: number, count: number): void => {
		if (count <= 0) return;
		const last = out.length - 2;
		const before = (out[last] ?? 0) + (out[last + 1] ?? 0);
		if (last >= 0 && first <= before + JOIN) out[last + 1] = first + count - (out[last] ?? 0);
		else out.push(first, count);
	};
	index.forEach(({ starts, reach, marks }, r) => {
		const spans = rows.spansAt[r] ?? 0;
		push(spans - 1, 1);
		const first = lowerBound(reach, from);
		push(spans + first, lowerBound(starts, to + 1) - first);
		const mark = lowerBound(marks, from - markReach);
		push(spans + starts.length + mark, lowerBound(marks, to + markReach + 1) - mark);
	});
	return out;
}

/** A run of neighbouring narrow spans drawn as one: spans `first`..`first + count - 1` of row `row` in time order. */
export interface Block {
	row: number;
	first: number;
	count: number;
	/** From the first one's start to the furthest end among them, in units. */
	start: number;
	end: number;
}

/** What a view shows too narrow to draw as it is. */
export interface Narrow {
	blocks: Block[];
	/** Lone short spans, each as (row, place in time order), two numbers a span. */
	lone: number[];
}

/** Every row's narrow spans at one zoom, whatever a view shows of them: per row its blocks in time order, and the
 *  places (in time order) of its lone short spans. */
export interface NarrowRuns {
	narrow: number;
	/** `reach[i]` is the furthest end among blocks 0..i: a block can end before the one before it does (a long span
	 *  between them parts two runs that overlap), so a search reads this, which rises. */
	rows: { blocks: Block[]; reach: Float64Array; lone: Uint32Array }[];
}

/**
 * The spans shorter than `narrow` units, one walk a row: a run of two or more of them, each beginning less than
 * `narrow` units after the ones before ended, is a block; one with no such neighbour is alone. A span of `narrow`
 * units or more is neither (the GPU draws it from its own instance), and parts the narrow ones either side of it.
 * Found over the whole row, so a block is the same spans and names the same count wherever a view cuts it: it changes
 * with the zoom alone.
 */
export function narrowRuns(index: readonly RowIndex[], narrow: number): NarrowRuns {
	const rows = index.map(({ starts, ends }, row) => {
		const blocks: Block[] = [];
		const lone: number[] = [];
		let first = -1;
		let count = 0;
		let end = 0;
		const close = (): void => {
			if (count >= 2) blocks.push({ row, first, count, start: starts[first] ?? 0, end });
			else if (count === 1) lone.push(first);
			count = 0;
		};
		for (let i = 0; i < starts.length; i += 1) {
			const s = starts[i] ?? 0;
			const e = ends[i] ?? 0;
			if (e - s >= narrow) {
				close();
				continue;
			}
			if (count > 0 && s - end < narrow) {
				count += 1;
				if (e > end) end = e;
				continue;
			}
			close();
			first = i;
			count = 1;
			end = e;
		}
		close();
		const reach = new Float64Array(blocks.length);
		let furthest = Number.NEGATIVE_INFINITY;
		blocks.forEach((block, i) => {
			furthest = Math.max(furthest, block.end);
			reach[i] = furthest;
		});
		return { blocks, reach, lone: Uint32Array.from(lone) };
	});
	return { narrow, rows };
}

/** The blocks and lone short spans of `runs` that reach `[from, to]` (units): found by binary search, so a view over a
 *  row of any length costs what it shows. */
export function narrowIn(
	runs: NarrowRuns,
	index: readonly RowIndex[],
	from: number,
	to: number,
): Narrow {
	const blocks: Block[] = [];
	const lone: number[] = [];
	runs.rows.forEach((row, r) => {
		const starts = index[r]?.starts;
		if (!starts) return;
		// Blocks are in order of their starts; no block before the first whose `reach` is in the view ends in it.
		for (let i = lowerBound(row.reach, from); i < row.blocks.length; i += 1) {
			const block = row.blocks[i];
			if (!block || block.start > to) break;
			if (block.end >= from) blocks.push(block);
		}
		let lo = 0;
		let hi = 0;
		// A lone span is shorter than the bound, so one that reaches the view began less than the bound before it.
		hi = row.lone.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if ((starts[row.lone[mid] ?? 0] ?? 0) < from - runs.narrow) lo = mid + 1;
			else hi = mid;
		}
		for (let i = lo; i < row.lone.length; i += 1) {
			const place = row.lone[i] ?? 0;
			if ((starts[place] ?? 0) > to) break;
			lone.push(r, place);
		}
	});
	return { blocks, lone };
}

/** How a block is named: its count and what its row's spans are called. */
export const blockLabel = (block: Block, row: StripRow): string => counted(block.count, row);

/** A count short enough for a block a few pixels wide: `2`, `940`, `1.2k`, `48k`, `1.2M`. */
export function shortCount(n: number): string {
	if (n < 1000) return String(n);
	const [scaled, suffix] = n < 999_500 ? [n / 1000, 'k'] : [n / 1_000_000, 'M'];
	return `${scaled < 9.95 ? scaled.toFixed(1).replace(/\.0$/, '') : Math.round(scaled)}${suffix}`;
}

/** `n` of a row's spans, by what the row calls them: "1 region", "12 regions". */
export function counted(n: number, row: StripRow): string {
	const [one, many] = row.noun ?? ['stretch', 'stretches'];
	return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
}

/** What a row holds, in words: "2 marks, 1 moment", and of a row of markers alone the markers. */
export function contents(row: StripRow): string {
	const markers = row.markers?.length ?? 0;
	const [one, many] = row.markerNoun ?? ['moment', 'moments'];
	const said = `${markers.toLocaleString('en-US')} ${markers === 1 ? one : many}`;
	if (markers === 0) return counted(row.spans.length, row);
	return row.spans.length === 0 ? said : `${counted(row.spans.length, row)}, ${said}`;
}

/** What is said of a spectrogram's tiles, and what asks again for those that failed: null where asking gives no more. */
export interface TilesNote {
	said: string;
	again: (() => void) | null;
}

/** What a press would do, as the pointer shows it: pick, take and move, or take by an edge. */
export type Grip = 'pointer' | 'grab' | 'ew-resize';

/** The spans a selection names (`picks`) that stand inside a block of `runs`, as (row, place in time order, pick),
 *  three numbers each: what `packNarrow` draws a block selected for. One walk of the rows, when the selection, a row
 *  or the zoom changes, never for a view. */
export function pickedInBlocks(
	runs: NarrowRuns,
	index: readonly RowIndex[],
	picks: readonly number[],
): number[] {
	const out: number[] = [];
	if (picks.length === 0) return out;
	index.forEach(({ row, order }, r) => {
		const blocks = runs.rows[r]?.blocks ?? [];
		if (blocks.length === 0) return;
		for (let place = 0; place < order.length; place += 1) {
			const pick = row.spans[order[place] ?? 0]?.pick;
			if (pick === undefined || !picks.includes(pick)) continue;
			// The last block that begins at or before this place holds it, or none does.
			let lo = 0;
			let hi = blocks.length;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				if ((blocks[mid]?.first ?? 0) <= place) lo = mid + 1;
				else hi = mid;
			}
			const block = blocks[lo - 1];
			if (block && place < block.first + block.count) out.push(r, place, pick);
		}
	});
	return out;
}

/** The view's narrow spans as instances, then the playhead's: one per row of `dense` (a lane drawn from its
 *  counts), the blocks, each lone span as its own instance (copied from `rows`) with `FLAG.forced`, and the playhead
 *  over the strip's whole `height`. A block holding one of `picked` (`pickedInBlocks`) carries that span's pick, so
 *  the selection inside it is drawn on it. */
export function packNarrow(
	narrow: Narrow,
	index: readonly RowIndex[],
	rows: Instances,
	dense: readonly number[],
	colours: StripColours,
	height: number,
	picked: readonly number[] = [],
): Instances {
	const count = narrow.blocks.length + narrow.lone.length / 2 + dense.length + 1;
	const words = new Uint32Array(count * INSTANCE_WORDS);
	const floats = new Float32Array(words.buffer);
	let at = 0;
	for (const r of dense) {
		const row = index[r];
		if (!row) continue;
		put(
			words,
			floats,
			at++,
			0,
			0,
			row.top + 3,
			row.top + row.row.height - 4,
			colourWord(colours.density),
			kindWord(KIND.density, 0, r),
			NO_PICK,
		);
	}
	for (const block of narrow.blocks) {
		const row = index[block.row];
		if (!row) continue;
		put(
			words,
			floats,
			at++,
			block.start,
			block.end,
			row.top + 2,
			row.top + row.row.height - 3,
			colourWord(colours.block),
			kindWord(KIND.block, FLAG.forced, block.row),
			pickIn(block, picked),
		);
	}
	for (let i = 0; i < narrow.lone.length; i += 2) {
		const from =
			((rows.spansAt[narrow.lone[i] ?? 0] ?? 0) + (narrow.lone[i + 1] ?? 0)) * INSTANCE_WORDS;
		const o = at++ * INSTANCE_WORDS;
		words.set(rows.words.subarray(from, from + INSTANCE_WORDS), o);
		words[o + 7] = ((words[o + 7] ?? 0) | (FLAG.forced << 8)) >>> 0;
	}
	put(words, floats, at++, 0, 0, 0, height, colourWord(colours.playhead), KIND.playhead, NO_PICK);
	return { words, count: at, spansAt: [] };
}

/** The pick of the first of `picked` (row, place, pick) that stands in `block`, or none. */
function pickIn(block: Block, picked: readonly number[]): number {
	for (let i = 0; i < picked.length; i += 3) {
		const place = picked[i + 1] ?? 0;
		if (picked[i] === block.row && place >= block.first && place < block.first + block.count)
			return picked[i + 2] ?? NO_PICK;
	}
	return NO_PICK;
}

/** How many of `marks` (rising, in units) fall in each of `columns` columns, the first beginning at unit `origin`
 *  and each `step` units wide: two binary searches a column. Answers the most in one column. */
export function columnCounts(
	marks: Float64Array,
	origin: number,
	step: number,
	columns: number,
	out: Uint32Array,
): number {
	let most = 0;
	let from = lowerBound(marks, origin);
	for (let c = 0; c < columns; c += 1) {
		const to = lowerBound(marks, origin + (c + 1) * step);
		const n = to - from;
		out[c] = n;
		if (n > most) most = n;
		from = to;
	}
	return most;
}

/** What a pointer at (`x`, `y`) is over: the ruler, the waveform, a row (and on it a block of merged spans, a span
 *  and near which of its edges, or a marker). `t` is in seconds. */
export type StripHit =
	| { area: 'ruler' | 'wave'; t: number }
	| {
			area: 'row';
			t: number;
			row: string;
			span: StripSpan | null;
			edge: 'start' | 'end' | null;
			marker: StripMarker | null;
			block: Block | null;
	  };

/** The span of `row` at unit `t`: the last one that began at or before it and has not ended. */
export function spanAtTime(row: RowIndex, t: number): StripSpan | null {
	// Walked back from the last that began, while any span that far back still runs (`reach`).
	for (let i = lowerBound(row.starts, t + 1) - 1; i >= 0 && t < (row.reach[i] ?? 0); i -= 1)
		if (t < (row.ends[i] ?? 0)) return row.row.spans[row.order[i] ?? 0] ?? null;
	return null;
}

/** The span of `block` nearest unit `t`: the one a press on a block takes when the strip cannot zoom the block apart.
 *  Every span of a block is shorter than the zoom's narrow bound, so the nearest is one of those about `t`. */
export function spanInBlock(row: RowIndex, block: Block, t: number): StripSpan | null {
	const first = block.first;
	const last = block.first + block.count - 1;
	const distance = (i: number): number => {
		const s = row.starts[i] ?? 0;
		const e = row.ends[i] ?? 0;
		return t < s ? s - t : t > e ? t - e : 0;
	};
	// The first of the block that begins after `t`, then back while a span that far back ends nearer than the best.
	let lo = first;
	let hi = last + 1;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if ((row.starts[mid] ?? 0) <= t) lo = mid + 1;
		else hi = mid;
	}
	let best = lo <= last ? lo : last;
	let near = distance(best);
	for (let i = lo - 1; i >= first && near > 0 && t - (row.reach[i] ?? 0) < near; i -= 1) {
		const d = distance(i);
		if (d < near) {
			near = d;
			best = i;
		}
	}
	return row.row.spans[row.order[best] ?? 0] ?? null;
}

export function hitTest(opts: {
	/** The seconds at the strip's left edge, and the seconds a CSS pixel lasts. */
	start: number;
	pixelSeconds: number;
	/** Where a unit is drawn, in CSS pixels from the left edge. */
	pixelOf: (unit: number) => number;
	index: readonly RowIndex[];
	narrow: Narrow;
	/** The rows drawn as counts (their marks are not there to take). */
	dense: readonly number[];
	wave: number;
	x: number;
	y: number;
	/** How near an edge, in pixels, a press takes the edge rather than the span. */
	grab?: number;
}): StripHit {
	const { start, pixelSeconds, pixelOf, index, narrow, dense, wave, x, y, grab = 6 } = opts;
	const t = start + x * pixelSeconds;
	if (y < RULER) return { area: 'ruler', t };
	if (y < RULER + wave) return { area: 'wave', t };
	for (let r = 0; r < index.length; r += 1) {
		const at = index[r];
		if (!at || y < at.top || y >= at.top + at.row.height) continue;
		const { row, starts, ends, order, reach: furthest, marks, markOrder } = at;
		// Drawn at `MIN_SPAN_PX` at the least, about its middle.
		const drawn = (s: number, e: number): [number, number] => {
			const x0 = pixelOf(s);
			const x1 = pixelOf(e);
			if (x1 - x0 >= MIN_SPAN_PX) return [x0, x1];
			const mid = (x0 + x1) / 2;
			return [mid - MIN_SPAN_PX / 2, mid + MIN_SPAN_PX / 2];
		};
		let marker: StripMarker | null = null;
		if (marks.length > 0 && !dense.includes(r)) {
			// The nearest marker within reach: one of the two about the pointer.
			let lo = 0;
			let hi = marks.length;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				if (pixelOf(marks[mid] ?? 0) < x) lo = mid + 1;
				else hi = mid;
			}
			let best = grab;
			for (const i of [lo - 1, lo]) {
				if (i < 0 || i >= marks.length) continue;
				const d = Math.abs(pixelOf(marks[i] ?? 0) - x);
				if (d <= best) {
					best = d;
					marker = row.markers?.[markOrder[i] ?? 0] ?? null;
				}
			}
		}
		let block: Block | null = null;
		for (const b of narrow.blocks) {
			if (b.row !== r) continue;
			const [x0, x1] = drawn(b.start, b.end);
			if (x0 - 1 <= x && x <= x1 + 1) block = b;
		}
		let span: StripSpan | null = null;
		let edge: 'start' | 'end' | null = null;
		if (block === null) {
			// The spans within reach begin at or before the pointer's reach, a short one's widening included; the
			// nearest edge among them wins.
			const reach = grab + MIN_SPAN_PX / 2;
			let lo = 0;
			let hi = starts.length;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				if (pixelOf(starts[mid] ?? 0) - reach <= x) lo = mid + 1;
				else hi = mid;
			}
			let near = Number.POSITIVE_INFINITY;
			// Back from the last within reach, while any span that far back is drawn up to the pointer's reach.
			for (let i = lo - 1; i >= 0 && pixelOf(furthest[i] ?? 0) + reach >= x; i -= 1) {
				const [x0, x1] = drawn(starts[i] ?? 0, ends[i] ?? 0);
				if (x < x0 - grab || x > x1 + grab) continue;
				const ds = Math.abs(x0 - x);
				const de = Math.abs(x1 - x);
				if (Math.min(ds, de) < near) {
					near = Math.min(ds, de);
					span = row.spans[order[i] ?? 0] ?? null;
					edge = near <= grab ? (ds <= de ? 'start' : 'end') : null;
				}
			}
		}
		return { area: 'row', t, row: row.id, span, edge, marker, block };
	}
	return { area: 'ruler', t };
}
