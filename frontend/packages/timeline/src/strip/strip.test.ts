import { describe, expect, it } from 'vitest';
import {
	blockLabel,
	columnCounts,
	hitTest,
	indexRows,
	narrowIn,
	narrowRuns,
	packNarrow,
	packRows,
	pickedInBlocks,
	rangesIn,
	shortCount,
	spanAtTime,
	spanInBlock,
	ticks,
	INSTANCE_WORDS,
	KIND,
	NO_PICK,
	type Rgba,
	type StripColours,
	type StripRow,
	type StripSpan,
} from './strip.ts';

const grey: Rgba = [0.5, 0.5, 0.5, 1];
const COLOURS: StripColours = {
	wave: grey,
	waveRms: grey,
	waveCut: grey,
	baseline: grey,
	lane: grey,
	tick: grey,
	playhead: grey,
	selection: grey,
	block: grey,
	density: grey,
	parts: [grey, grey],
};

const span = (start: number, end: number, pick?: number): StripSpan => ({
	key: `${start}`,
	start,
	end,
	pick,
});
const row = (spans: StripSpan[], more: Partial<StripRow> = {}): StripRow => ({
	id: 'regions',
	label: 'Regions',
	height: 24,
	spans,
	noun: ['region', 'regions'],
	...more,
});

describe('spans too narrow to draw as they are', () => {
	// Units are pixels here, and a span under 4 of them is narrow.
	const spans = [
		span(0, 2),
		span(3, 5),
		span(6, 7),
		// A long span parts the narrow ones either side of it.
		span(8, 40),
		span(41, 42),
		// Alone: its neighbours begin 4 units or more from it.
		span(100, 101),
		span(200, 202),
		span(203, 204),
	];
	const index = indexRows([row(spans)], 0);
	const narrowSpans = (rows: typeof index, from: number, to: number, narrow: number) =>
		narrowIn(narrowRuns(rows, narrow), rows, from, to);

	it('merge into a block where two or more neighbour each other, and stand alone where they do not', () => {
		const { blocks, lone } = narrowSpans(index, 0, 1000, 4);
		expect(blocks).toEqual([
			{ row: 0, first: 0, count: 3, start: 0, end: 7 },
			{ row: 0, first: 6, count: 2, start: 200, end: 204 },
		]);
		// (row, place in time order) of each: the one after the long span, and the one at 100.
		expect(lone).toEqual([0, 4, 0, 5]);
		const [first] = blocks;
		if (!first) throw new Error('no block');
		expect(blockLabel(first, index[0]!.row)).toBe('3 regions');
		expect(blockLabel({ ...first, count: 12_345 }, row([], { noun: undefined }))).toBe(
			'12,345 stretches',
		);
	});

	it('are the same blocks wherever a view cuts them, and only those that reach the view', () => {
		// From unit 4 the first block is cut by the view's edge, and is still its three spans from unit 0.
		expect(narrowSpans(index, 4, 50, 4)).toEqual({
			blocks: [{ row: 0, first: 0, count: 3, start: 0, end: 7 }],
			lone: [0, 4],
		});
		// A lone span that began under the bound before the view still reaches it; past the view nothing is taken.
		expect(narrowSpans(index, 46, 150, 4)).toEqual({ blocks: [], lone: [0, 5] });
		expect(narrowSpans(index, 41.5, 60, 4).lone).toEqual([0, 4]);
		// Zoomed in until nothing is under the bound, each is drawn from its own instance.
		expect(narrowSpans(index, 0, 1000, 1)).toEqual({ blocks: [], lone: [] });
	});

	it('are packed for the view as its blocks, then its lone spans, then the playhead', () => {
		const rows = packRows(index, COLOURS);
		// The row's rule, then its spans.
		expect(rows.count).toBe(1 + spans.length);
		const packed = packNarrow(narrowSpans(index, 0, 1000, 4), index, rows, [], COLOURS, 42);
		const kindOf = (i: number): number => (packed.words[i * INSTANCE_WORDS + 7] ?? 0) & 0xff;
		expect(Array.from({ length: packed.count }, (_, i) => kindOf(i))).toEqual([
			KIND.block,
			KIND.block,
			KIND.span,
			KIND.span,
			KIND.playhead,
		]);
	});

	it('are found where a block ends before the one before it does', () => {
		// Two short spans end at 103; a long one beginning at 100.5 parts them from two more, which end at 101.7.
		const parted = indexRows(
			[
				row([
					span(100, 103),
					span(100.1, 103),
					span(100.5, 200),
					span(101, 101.5),
					span(101.6, 101.7),
				]),
			],
			0,
		);
		const runs = narrowRuns(parted, 4);
		expect(runs.rows[0]?.blocks.map((block) => block.end)).toEqual([103, 101.7]);
		// A view from 102 is reached by the first block alone, though the last block ends before the view.
		expect(narrowIn(runs, parted, 102, 150).blocks).toEqual([
			{ row: 0, first: 0, count: 2, start: 100, end: 103 },
		]);
	});

	it('carry the pick of a selected span that stands inside a block, so the block is drawn selected', () => {
		const picks = indexRows(
			[row([span(0, 2, 7), span(3, 5, 8), span(50, 90, 9), span(100, 101, 10)])],
			0,
		);
		const runs = narrowRuns(picks, 4);
		// Span 8 is the block's second; span 9 is drawn as itself and span 10 is alone, so neither is in a block.
		expect(pickedInBlocks(runs, picks, [8, 9, 10])).toEqual([0, 1, 8]);
		expect(pickedInBlocks(runs, picks, [9])).toEqual([]);
		const pickOf = (picked: number[]): number | undefined =>
			packNarrow(
				narrowIn(runs, picks, 0, 1000),
				picks,
				packRows(picks, COLOURS),
				[],
				COLOURS,
				42,
				picked,
			).words[8];
		expect([pickOf([0, 1, 8]), pickOf([])]).toEqual([8, NO_PICK]);
	});

	it('give a press on a block that cannot be zoomed apart the span of it nearest the pointer', () => {
		const [block] = narrowRuns(index, 4).rows[0]?.blocks ?? [];
		const at = index[0];
		if (!block || !at) throw new Error('no block');
		// The block is the spans 0–2, 3–5 and 6–7.
		expect([0.5, 2.4, 2.6, 5.4, 5.6, 6.5, 30].map((t) => spanInBlock(at, block, t)?.start)).toEqual(
			[0, 0, 3, 3, 6, 6, 6],
		);
	});
});

describe('spans that overlap', () => {
	// A turn from 0 to 1,000 under twenty short ones, each of which begins after it and ends long before it does.
	const long = span(0, 1000, 99);
	const short = Array.from({ length: 20 }, (_, i) => span(10 + i * 10, 15 + i * 10, i));
	const index = indexRows([row([long, ...short])], 0);

	it('are each found at a moment however many began after the one that still runs', () => {
		const [at] = index;
		if (!at) throw new Error('no row');
		// At 500 the twenty short ones have all begun and ended; the long one still runs.
		expect(spanAtTime(at, 500)?.pick).toBe(99);
		expect(spanAtTime(at, 12)?.pick).toBe(0);
		expect(spanAtTime(at, 1000)).toBeNull();
		expect(
			hitTest({
				start: 0,
				pixelSeconds: 1,
				pixelOf: (unit) => unit,
				index,
				narrow: { blocks: [], lone: [] },
				dense: [],
				wave: 0,
				x: 500,
				y: 30,
			}),
		).toMatchObject({ span: { pick: 99 }, edge: null });
	});

	it('are held as ending where they start when given an end before their start', () => {
		const [reversed] = indexRows([row([span(10, 5)])], 0);
		expect([...(reversed?.ends ?? [])]).toEqual([10]);
	});
});

describe('the rows as instances', () => {
	it('carry each time as two words, what selects it, and are in time order whatever order they were given in', () => {
		const late = 2 ** 32 + 7;
		const index = indexRows([row([span(late, late + 10, 5), span(1, 2)])], 0);
		const { words } = packRows(index, COLOURS);
		const at = (i: number): number[] => [
			...words.subarray(i * INSTANCE_WORDS, i * INSTANCE_WORDS + 4),
		];
		expect(at(1)).toEqual([1, 0, 2, 0]);
		expect(at(2)).toEqual([7, 1, 17, 1]);
		expect([words[1 * INSTANCE_WORDS + 8], words[2 * INSTANCE_WORDS + 8]]).toEqual([NO_PICK, 5]);
	});
});

describe('what of the rows a view draws', () => {
	it('is each row’s rule, the spans that reach the view and the markers within a diamond of it', () => {
		// A thousand spans of 10 units end to end, and a marker every 100.
		const rows: StripRow[] = [
			{
				id: 'a',
				label: 'a',
				height: 20,
				spans: Array.from({ length: 1000 }, (_, i) => span(i * 10, i * 10 + 10)),
				markers: Array.from({ length: 100 }, (_, i) => ({ key: `${i}`, t: i * 100, colour: grey })),
			},
		];
		const index = indexRows(rows, 0);
		const packed = packRows(index, COLOURS);
		expect(packed.count).toBe(1101);
		// Units 5,000 to 5,019: the rule; the spans at places 499 (it ends at 5,000) to 501; the markers at 4,900 to
		// 5,100 with a reach of 100.
		expect(rangesIn(index, packed, 5000, 5019, 100)).toEqual([0, 1, 500, 3, 1050, 3]);
		// The whole row is one stretch.
		expect(rangesIn(index, packed, 0, 10_000, 0)).toEqual([0, 1101]);
		// Stretches a few instances apart are drawn as one: the rule and, 39 instances on, the spans from 4,000.
		expect(rangesIn(index, packed, 400, 409, 0)).toEqual([0, 42, 1005, 1]);
		// And so are neighbouring ones.
		expect(rangesIn(index, packed, 0, 300, 0)).toEqual([0, 32, 1001, 4]);
		expect(rangesIn(index, packed, 0, 19, 0)).toEqual([0, 3, 1001, 1]);
	});

	it('still draws a long span that began before a view of later, shorter ones', () => {
		const rows: StripRow[] = [
			{
				id: 'a',
				label: 'a',
				height: 20,
				spans: [
					span(0, 100_000),
					...Array.from({ length: 500 }, (_, i) => span(10 + i * 10, 15 + i * 10)),
				],
			},
		];
		const index = indexRows(rows, 0);
		const ranges = rangesIn(index, packRows(index, COLOURS), 4000, 4020, 0);
		// From the long span (place 0) on: its reach covers the view, so its rule and everything from it to the view's end: 403 spans.
		expect(ranges).toEqual([0, 404]);
	});
});

describe('a block’s count', () => {
	it('is written short where the block is narrow', () => {
		expect(
			[2, 940, 1000, 1234, 9949, 9950, 48_200, 999_499, 999_500, 1_234_000].map(shortCount),
		).toEqual(['2', '940', '1k', '1.2k', '9.9k', '10k', '48k', '999k', '1M', '1.2M']);
	});
});

describe('the ruler', () => {
	it('steps down to microseconds as the view shortens', () => {
		// 50 samples of 48 kHz across 1,200 pixels: a tick every 100 µs is 115 pixels apart.
		const from = 10_740;
		expect(
			ticks({ start: from, end: from + 50 / 48_000 }, 1200).map((t) =>
				Math.round((t - from) * 1e6),
			),
		).toEqual([0, 100, 200, 300, 400, 500, 600, 700, 800, 900, 1000]);
		expect(ticks({ start: 0, end: 0.05 }, 1200)).toEqual([
			0, 0.005, 0.01, 0.015, 0.02, 0.025, 0.03, 0.035, 0.04, 0.045, 0.05,
		]);
	});
});

describe('a crowded lane’s marks', () => {
	it('are counted a column from where the view begins, and the most in one answered', () => {
		const marks = Float64Array.from([5, 10, 11, 12, 19.5, 20, 31, 99]);
		const out = new Uint32Array(3);
		expect(columnCounts(marks, 10, 10, 3, out)).toBe(4);
		expect([...out]).toEqual([4, 1, 1]);
	});
});

describe('a pointer on the strip', () => {
	const rows = [
		row([span(100, 300, 0), span(500, 502, 1), span(700, 701), span(703, 704)], {
			markers: [{ key: 'k', t: 400, colour: grey }],
		}),
	];
	const index = indexRows(rows, 0);
	const narrowSpans = (rows: typeof index, from: number, to: number, narrow: number) =>
		narrowIn(narrowRuns(rows, narrow), rows, from, to);
	// A unit a pixel, the view from 0; the row is under an 18-pixel ruler.
	const at = (x: number, narrow = narrowSpans(index, 0, 1000, 4), dense: number[] = []) =>
		hitTest({
			start: 0,
			pixelSeconds: 1,
			pixelOf: (unit) => unit,
			index,
			narrow,
			dense,
			wave: 0,
			x,
			y: 30,
		});

	it('takes a span by its nearer edge within reach, and its body past it', () => {
		expect(at(103)).toMatchObject({ area: 'row', span: { pick: 0 }, edge: 'start' });
		expect(at(296)).toMatchObject({ span: { pick: 0 }, edge: 'end' });
		expect(at(200)).toMatchObject({ span: { pick: 0 }, edge: null, block: null });
		expect(at(350)).toMatchObject({ span: null, marker: null });
	});

	it('takes a lone short span where it is drawn, a pixel and a half at the least', () => {
		expect(at(501)).toMatchObject({ span: { pick: 1 } });
		// A twentieth of a pixel long, drawn about its middle.
		const short = indexRows([row([span(500, 500.05, 9)])], 0);
		const hit = hitTest({
			start: 0,
			pixelSeconds: 1,
			pixelOf: (unit) => unit,
			index: short,
			narrow: narrowSpans(short, 0, 1000, 4),
			dense: [],
			wave: 0,
			x: 500.6,
			y: 30,
			grab: 0,
		});
		expect(hit).toMatchObject({ span: { pick: 9 } });
		// Left of where it begins too: it is drawn about its middle.
		expect(
			hitTest({
				start: 0,
				pixelSeconds: 1,
				pixelOf: (unit) => unit,
				index: short,
				narrow: narrowSpans(short, 0, 1000, 4),
				dense: [],
				wave: 0,
				x: 499.5,
				y: 30,
				grab: 0,
			}),
		).toMatchObject({ span: { pick: 9 } });
	});

	it('takes a block rather than the spans it stands for, and a marker unless its lane is drawn as counts', () => {
		expect(at(702)).toMatchObject({ block: { first: 2, count: 2 }, span: null });
		expect(at(402)).toMatchObject({ marker: { key: 'k' } });
		expect(at(402, undefined, [0])).toMatchObject({ marker: null });
		expect(
			hitTest({
				start: 5,
				pixelSeconds: 2,
				pixelOf: (u) => u,
				index,
				narrow: { blocks: [], lone: [] },
				dense: [],
				wave: 64,
				x: 10,
				y: 40,
			}),
		).toEqual({
			area: 'wave',
			t: 25,
		});
	});
});
