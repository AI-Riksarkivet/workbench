/**
 * The atlas's pictures, the pure part (#45): which picture a point is drawn with, which points draw one and with what
 * count, and which pictures the GPU's tiles keep.
 */
import { describe, expect, it } from 'vitest';
import { buildGrid } from './atlas-grid.ts';
import {
	CELL_PX,
	cellSide,
	FILL,
	declutter,
	indicesInCells,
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
	frameTileRole: 'frame',
	hasCapability: (name) => name === 'frames',
	whyWithout: () => null,
	...over,
});

describe('the picture a point is drawn with', () => {
	it('is a chunk’s own frame, never its document’s thumbnail repeated, and a document’s thumbnail only for a document', () => {
		expect(thumbSource(chunks())).toEqual({ role: 'frame' });
		expect(thumbSource(chunks({ frameTileRole: 'frame_thumbnail' }))).toEqual({
			role: 'frame_thumbnail',
		});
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

	it('is none, with why, where the description names its pictures and the tables do not hold them', () => {
		const lost: Record<string, string> = {
			frames: 'the frames are read from shots, which is not in this dataset',
			'document.thumbnail': 'the thumbnail, the column small, holds text, not pictures',
		};
		const view = { hasThumbnail: false, hasCapability: () => false };
		const whyWithout = (role: string) => lost[role] ?? null;
		expect(thumbSource(chunks({ ...view, whyWithout }))).toEqual({
			role: null,
			reason: 'The frames are read from shots, which is not in this dataset.',
		});
		expect(thumbSource(chunks({ ...view, whyWithout, keyFields: ['doc_id'] }))).toEqual({
			role: null,
			reason: 'The thumbnail, the column small, holds text, not pictures.',
		});
	});

	it('is named from what the points carry, a number or a text, and by no frame until a point has arrived', () => {
		const pts = {
			docs: ['film-a', 'film-b'],
			doc: Int32Array.from([1, 0]),
			keys: { speech_id: ['reel a', ''], chunk_id: [7, Number.NaN] },
		};
		const view = chunks();
		expect(pointItem({ role: 'frame' }, pts, 0, view)).toEqual({
			role: 'frame',
			doc_id: 'film-b',
			keys: ['reel a', '7'],
			frame_idx: 0,
		});
		expect(pointItem({ role: 'frame_thumbnail' }, pts, 0, view)).toMatchObject({
			role: 'frame_thumbnail',
			keys: ['reel a', '7'],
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
	// Cell [0, 4)² stands for 4 points with point 3 (2, 1.9); cell [8, 12) × [0, 4) for point 4 (9, 1) alone.
	const xs = Float32Array.from([1, 2.1, 3, 2, 9]);
	const ys = Float32Array.from([1, 2.1, 3, 1.9, 1]);
	const state = new Uint8Array(5);
	const cells = [
		{ x: 2, y: 2, rep: 3, count: 4 },
		{ x: 10, y: 2, rep: 4, count: 1 },
	];
	const boxes = (placed: PlacedCell[]) =>
		placed.map((cell) => ({ ...cell, halfX: cell.half, halfY: cell.half }));

	it('on the grid is its cell’s centre, and at points its representative’s own position, the higher drawn first', () => {
		expect(placeCells(cells, xs, ys, state, 'grid', 4)).toEqual([
			{ x: 2, y: 2, rep: 3, count: 4, drawX: 2, drawY: 2, half: 2 * FILL, cells: [{ x: 2, y: 2 }] },
			{
				x: 10,
				y: 2,
				rep: 4,
				count: 1,
				drawX: 10,
				drawY: 2,
				half: 2 * FILL,
				cells: [{ x: 10, y: 2 }],
			},
		]);
		expect(placeCells(cells, xs, ys, state, 'points', 4)).toEqual([
			{
				x: 10,
				y: 2,
				rep: 4,
				count: 1,
				drawX: 9,
				drawY: 1,
				half: 2 * FILL,
				cells: [{ x: 10, y: 2 }],
			},
			{
				x: 2,
				y: 2,
				rep: 3,
				count: 4,
				drawX: 2,
				drawY: ys[3],
				half: 2 * FILL,
				cells: [{ x: 2, y: 2 }],
			},
		]);
		expect(readPlacement('points')).toBe('points');
		for (const other of [null, '', 'grid', 'Points', 'scatter'])
			expect(readPlacement(other)).toBe('grid');
	});

	it('never overlaps another at points, however close their points lie across a cell’s edge', () => {
		// Six by six cells of side 4, each drawn with a point anywhere in it: on an edge, in a corner, inside.
		const side = 4;
		const spots = [0, 0.01, 1, 2, 3, 3.99];
		const px: number[] = [];
		const py: number[] = [];
		const laid: { x: number; y: number; rep: number; count: number }[] = [];
		for (let cy = 0; cy < 6; cy++) {
			for (let cx = 0; cx < 6; cx++) {
				const rep = px.length;
				px.push(cx * side + spots[(cx * 5 + cy) % 6]!);
				py.push(cy * side + spots[(cy * 5 + cx * 3) % 6]!);
				laid.push({ x: (cx + 0.5) * side, y: (cy + 0.5) * side, rep, count: 1 });
			}
		}
		const placed = placeCells(
			laid,
			Float32Array.from(px),
			Float32Array.from(py),
			new Uint8Array(px.length),
			'points',
			side,
		);
		const apart = (a: PlacedCell, b: PlacedCell): boolean =>
			Math.abs(a.drawX - b.drawX) >= a.half + b.half ||
			Math.abs(a.drawY - b.drawY) >= a.half + b.half;
		const overlapping = placed.flatMap((a, i) =>
			placed.slice(i + 1).flatMap((b) => (apart(a, b) ? [] : [[a.rep, b.rep]])),
		);
		expect(overlapping).toEqual([]);
		// Every cell is drawn or stands in a drawn picture's count.
		expect(placed.reduce((n, cell) => n + cell.count, 0)).toBe(laid.length);
	});

	it('at points takes a neighbour it would overlap into its own count and cells, and zoomed in draws both', () => {
		// Point 4 at (5, 1) alone in [4, 8) × [0, 4): its picture would overlap cell [0, 4)²'s, drawn first for its
		// larger count, which now stands for all five points.
		const near = Float32Array.from([1, 2.1, 3, 2, 5]);
		const merged = placeCells(
			[
				{ x: 2, y: 2, rep: 3, count: 4 },
				{ x: 6, y: 2, rep: 4, count: 1 },
			],
			near,
			ys,
			state,
			'points',
			4,
		);
		expect(merged).toEqual([
			{
				x: 2,
				y: 2,
				rep: 3,
				count: 5,
				drawX: 2,
				drawY: ys[3],
				half: 2 * FILL,
				cells: [
					{ x: 2, y: 2 },
					{ x: 6, y: 2 },
				],
			},
		]);
		// A lasso round the picture takes every point it stands for.
		expect(indicesInCells(near, ys, merged[0]!.cells, 4)).toEqual([0, 1, 2, 3, 4]);
		// Twice as close the cells halve and so do the pictures: point 4 draws apart from the others.
		const closer = placeCells(
			[
				{ x: 1, y: 1, rep: 0, count: 1 },
				{ x: 3, y: 3, rep: 2, count: 2 },
				{ x: 5, y: 1, rep: 4, count: 1 },
			],
			near,
			ys,
			state,
			'points',
			2,
		);
		expect(closer.map((cell) => [cell.rep, cell.count])).toEqual([
			[0, 1],
			[4, 1],
			[2, 2],
		]);
	});

	it('is where a hover finds it', () => {
		const grid = boxes(placeCells(cells, xs, ys, state, 'grid', 4));
		expect(pictureAt(grid, 11.5, 3.5)?.rep).toBe(4);
		expect(pictureAt(grid, 9, -0.5)).toBeNull();
		const points = boxes(placeCells(cells, xs, ys, state, 'points', 4));
		expect(pictureAt(points, 9, -0.5)?.rep).toBe(4);
		expect(pictureAt(points, 11.5, 3.5)).toBeNull();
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
