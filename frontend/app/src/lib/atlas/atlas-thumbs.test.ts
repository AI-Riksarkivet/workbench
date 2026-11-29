/**
 * The atlas's pictures, the pure part (#45): which picture a point is drawn with, which points draw one and with what
 * count, and which pictures the GPU's tiles keep.
 */
import { describe, expect, it } from 'vitest';
import { buildGrid } from './atlas-grid.ts';
import {
	CELL_PX,
	cellSide,
	declutter,
	pictureAt,
	placeCells,
	pointItem,
	readPlacement,
	thumbSource,
	TileLru,
	type PlacedCell,
	type ThumbView,
} from './atlas-thumbs.ts';

const chunks = (over: Partial<ThumbView> = {}): ThumbView => ({
	keyFields: ['doc_id', 'speech_id', 'chunk_id'],
	docKeyField: 'doc_id',
	hasThumbnail: true,
	hasCapability: (name) => name === 'frames',
	...over,
});

describe('the picture a point is drawn with', () => {
	it('is a chunk’s own frame, never its document’s thumbnail repeated, and a document’s thumbnail only for a document', () => {
		expect(thumbSource(chunks())).toEqual({ role: 'frame' });
		expect(thumbSource(chunks({ hasCapability: () => false }))).toMatchObject({
			role: null,
			reason: expect.stringMatching(/no frames.*one picture for every chunk/),
		});
		expect(thumbSource(chunks({ keyFields: ['doc_id'] }))).toEqual({ role: 'thumbnail' });
		expect(thumbSource(chunks({ keyFields: ['doc_id'], hasThumbnail: false }))).toMatchObject({
			role: null,
			reason: expect.stringMatching(/no thumbnails/),
		});
	});

	it('is named from what the points carry, and by no frame when a key is not an integer', () => {
		const pts = {
			docs: ['film-a', 'film-b'],
			doc: Int32Array.from([1, 0]),
			keys: { speech_id: [0, 2], chunk_id: [7, 1.5] },
		};
		const view = chunks();
		expect(pointItem({ role: 'frame' }, pts, 0, view)).toEqual({
			role: 'frame',
			doc_id: 'film-b',
			keys: [0, 7],
			frame_idx: 0,
		});
		expect(pointItem({ role: 'frame' }, pts, 1, view)).toBeNull();
		expect(pointItem({ role: 'thumbnail' }, pts, 1, view)).toEqual({
			role: 'thumbnail',
			doc_id: 'film-a',
		});
	});
});

describe('the cells that draw a picture', () => {
	it('are between CELL_PX and twice that on screen, a power of two in data units', () => {
		for (const scale of [0.37, 1, 13, 500]) {
			const side = cellSide(scale, 1.5);
			expect(Number.isInteger(Math.log2(side))).toBe(true);
			const onScreen = (side * scale) / 1.5;
			expect(onScreen).toBeGreaterThanOrEqual(CELL_PX);
			expect(onScreen).toBeLessThan(2 * CELL_PX);
		}
	});

	// Points 0..3 share the cell [0, 4)²; 4 is alone in [4, 8) × [0, 4); 5 is outside the view's cells; 6 is in the
	// first cell, at its centre, hidden where a test says so.
	const xs = Float32Array.from([1, 2.1, 3, 2, 5, 40, 2]);
	const ys = Float32Array.from([1, 2.1, 3, 1.9, 1, 40, 2]);
	const grid = buildGrid(xs, ys);
	const view = { minX: 0.5, minY: 0.5, maxX: 6.5, maxY: 3.5 };

	it('stand for every point of their cell, drawn with the one nearest its centre, a hidden point in none', () => {
		const state = Uint8Array.from([0, 0, 0, 0, 0, 0, 3]);
		expect(declutter(grid, xs, ys, state, view, 4, 10)).toEqual([
			{ x: 2, y: 2, rep: 3, count: 4 },
			{ x: 6, y: 2, rep: 4, count: 1 },
		]);
	});

	it('prefer a point that is not dimmed, leave a cell past the threshold as dots, and keep the nearest to the view', () => {
		const dimmed = Uint8Array.from([0, 2, 0, 2, 0, 0, 3]);
		expect(declutter(grid, xs, ys, dimmed, view, 4, 10)[0]).toEqual({
			x: 2,
			y: 2,
			rep: 0,
			count: 4,
		});
		const state = new Uint8Array(7);
		expect(declutter(grid, xs, ys, state, view, 4, 10, 5)).toEqual([
			{ x: 2, y: 2, rep: 6, count: 5 },
			{ x: 6, y: 2, rep: 4, count: 1 },
		]);
		expect(declutter(grid, xs, ys, state, view, 4, 10, 4)).toEqual([
			{ x: 6, y: 2, rep: 4, count: 1 },
		]);
		expect(declutter(grid, xs, ys, state, view, 4, 1)).toEqual([{ x: 2, y: 2, rep: 6, count: 5 }]);
	});

	it('choose the same picture wherever the camera rests within the cell', () => {
		const state = new Uint8Array(7);
		const shifted = { minX: 0.9, minY: 0.2, maxX: 6.1, maxY: 3.9 };
		const reps = (rect: typeof view) =>
			declutter(grid, xs, ys, state, rect, 4, 10).map((cell) => cell.rep);
		expect(reps(shifted)).toEqual(reps(view));
	});
});

describe('where a picture is drawn', () => {
	// Cell [0, 4)² stands for 4 points with point 3 (2, 1.9); cell [4, 8) × [0, 4) for point 4 (5, 1) alone.
	const xs = Float32Array.from([1, 2.1, 3, 2, 5]);
	const ys = Float32Array.from([1, 2.1, 3, 1.9, 1]);
	const cells = [
		{ x: 2, y: 2, rep: 3, count: 4 },
		{ x: 6, y: 2, rep: 4, count: 1 },
	];
	const boxes = (placed: PlacedCell[]) => placed.map((cell) => ({ ...cell, halfX: 2, halfY: 2 }));

	it('on the grid is its cell’s centre, and at points its representative’s own position, the higher drawn first', () => {
		expect(placeCells(cells, xs, ys, 'grid')).toEqual([
			{ x: 2, y: 2, rep: 3, count: 4, drawX: 2, drawY: 2 },
			{ x: 6, y: 2, rep: 4, count: 1, drawX: 6, drawY: 2 },
		]);
		expect(placeCells(cells, xs, ys, 'points')).toEqual([
			{ x: 6, y: 2, rep: 4, count: 1, drawX: 5, drawY: 1 },
			{ x: 2, y: 2, rep: 3, count: 4, drawX: 2, drawY: ys[3] },
		]);
		expect(readPlacement('points')).toBe('points');
		for (const other of [null, '', 'grid', 'Points', 'scatter'])
			expect(readPlacement(other)).toBe('grid');
	});

	it('is where a hover finds it, the one drawn last where two overlap', () => {
		const grid = boxes(placeCells(cells, xs, ys, 'grid'));
		expect(pictureAt(grid, 7.5, 3.5)?.rep).toBe(4);
		expect(pictureAt(grid, 5, -0.5)).toBeNull();
		const points = boxes(placeCells(cells, xs, ys, 'points'));
		expect(pictureAt(points, 5, -0.5)?.rep).toBe(4);
		expect(pictureAt(points, 7.5, 3.5)).toBeNull();
		// (3.4, 1.5) lies under both pictures: the lower one, drawn over the other, is found.
		expect(pictureAt(points, 3.4, 1.5)?.rep).toBe(3);
	});
});

describe('the tiles the pictures are kept in', () => {
	it('evict the least recently used picture that is not on screen, and none when all are', () => {
		const lru = new TileLru(2);
		const a = lru.claim('a', new Set());
		const b = lru.claim('b', new Set());
		expect([a?.evicted, b?.evicted]).toEqual([null, null]);
		expect(lru.use('a')).toBe(a?.tile);
		// `b` is now the least recently used, `a` is on screen: `b` goes.
		expect(lru.claim('c', new Set(['a']))).toEqual({ tile: b?.tile, evicted: 'b' });
		expect(lru.claim('d', new Set(['a', 'c']))).toBeNull();
		lru.release('c');
		expect(lru.claim('d', new Set(['a']))).toEqual({ tile: b?.tile, evicted: null });
		expect(lru.size).toBe(2);
	});
});
