import { describe, expect, it } from 'vitest';
import { LabelPlacer, type LabelAsk, type PlacedLabel } from './placement.ts';

const VIEW = { width: 1000, height: 600 };
const ask = (x: number, y: number, over: Partial<LabelAsk> = {}): LabelAsk => ({
	x,
	y,
	width: 80,
	height: 16,
	gap: 10,
	...over,
});
const overlaps = (a: PlacedLabel, b: PlacedLabel): boolean =>
	a.left < b.left + b.width &&
	b.left < a.left + a.width &&
	a.top < b.top + b.height &&
	b.top < a.top + a.height;

describe('names laid out on a canvas', () => {
	it('keeps every pair apart, the earlier ask winning the place', () => {
		// Two hundred marks crowded into a corner: far more names than fit.
		const asks = Array.from({ length: 200 }, (_, i) =>
			ask(300 + ((i * 37) % 200), 200 + ((i * 53) % 160)),
		);

		const placed = new LabelPlacer(VIEW).place(asks, { sides: ['below'], budget: 200 });

		expect(placed[0]?.ask).toBe(0);
		expect(placed.length).toBeGreaterThan(5);
		expect(placed.length).toBeLessThan(200);
		const clashes = placed.flatMap((a, i) => placed.slice(i + 1).filter((b) => overlaps(a, b)));
		expect(clashes).toEqual([]);
	});

	it('takes the next side where the first is held by another mark, and never covers a mark', () => {
		const marks = [
			{ x: 500, y: 300, radius: 8 },
			{ x: 500, y: 322, radius: 8 },
		];

		const [name] = new LabelPlacer(VIEW, marks).place([ask(500, 300)], {
			sides: ['below', 'above'],
			budget: 1,
		});

		expect(name).toEqual({ ask: 0, left: 460, top: 274, width: 80, height: 16 });
	});

	it('judges a name written along a line by its own slant: over a mark on the line, clear of one beside it', () => {
		const along = ask(500, 300, { gap: 0, turn: [Math.SQRT1_2, Math.SQRT1_2] });
		const placed = (x: number, y: number) =>
			new LabelPlacer(VIEW, [{ x, y, radius: 8 }]).place([along], { sides: ['centre'], budget: 1 });

		expect(placed(520, 320)).toEqual([]);
		// Within the upright box the slanted name lies in, and off the name itself.
		expect(placed(522, 278)).toHaveLength(1);
	});

	it('draws a pinned name over marks that a free one gives way to', () => {
		const marks = [{ x: 500, y: 318, radius: 9 }];
		const options = { sides: ['below'] as const, budget: 5 };
		const place = (asks: LabelAsk[]) => new LabelPlacer(VIEW, marks).place(asks, options);

		expect(place([ask(500, 300)])).toEqual([]);
		expect(place([ask(500, 300, { pinned: true })])).toHaveLength(1);
	});

	it('draws a pinned name no side is clear for where it covers the fewest marks', () => {
		const small = { radius: 6 };
		const marks = [
			{ x: 480, y: 318, ...small },
			{ x: 520, y: 318, ...small },
			{ x: 540, y: 300, ...small },
			{ x: 575, y: 300, ...small },
			{ x: 440, y: 300, ...small },
			{ x: 470, y: 300, ...small },
			// Above, one mark, wide enough to lie in several buckets.
			{ x: 512, y: 250, radius: 30 },
		];

		const [name] = new LabelPlacer(VIEW, marks).place([ask(500, 300, { pinned: true })], {
			sides: ['below', 'right', 'left', 'above'],
			budget: 1,
		});

		expect(name).toMatchObject({ left: 460, top: 274 });
	});

	it('places a later call’s names clear of the ones an earlier call placed', () => {
		const placer = new LabelPlacer(VIEW);
		const first = placer.place([ask(500, 300)], { sides: ['below'], budget: 5 });
		const second = placer.place([ask(510, 300), ask(700, 300)], { sides: ['below'], budget: 5 });

		expect(first).toHaveLength(1);
		expect(second.map((p) => p.ask)).toEqual([1]);
	});

	it('leaves out a name the canvas’s edge would cut, unless it is pinned', () => {
		const place = (ask: LabelAsk) =>
			new LabelPlacer(VIEW).place([ask], { sides: ['below'], budget: 1 });

		expect(place(ask(20, 300))).toEqual([]);
		expect(place(ask(20, 300, { pinned: true }))).toHaveLength(1);
	});

	it('draws a pinned name on a side the canvas’s edge leaves whole, before one it cuts', () => {
		// Every side of a mark in the corner is held by another mark: over which of them is what is chosen.
		const marks = [
			{ x: 20, y: 322, radius: 8 },
			{ x: 60, y: 300, radius: 8 },
		];
		const pinned = ask(20, 300, { pinned: true });

		const [name] = new LabelPlacer(VIEW, marks).place([pinned], {
			sides: ['below', 'right', 'left'],
			budget: 1,
		});

		expect(name).toMatchObject({ left: 30, top: 292 });
	});

	it('draws no more than its budget, and spends none of it on names outside the view', () => {
		const inside = Array.from({ length: 12 }, (_, i) =>
			ask(60 + (i % 6) * 150, 100 + 200 * (i % 2)),
		);
		const outside = Array.from({ length: 50 }, (_, i) => ask(-500 - i * 100, 100));

		const placed = new LabelPlacer(VIEW).place([...outside, ...inside], {
			sides: ['below'],
			budget: 4,
		});

		expect(placed.map((p) => p.ask)).toEqual([50, 51, 52, 53]);
	});
});
