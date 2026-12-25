import { describe, expect, it } from 'vitest';
import {
	CASING,
	contrast,
	EDGE,
	INSIDE,
	OUTSIDE,
	proposalCrossSection,
	referenceCasing,
	referenceStrokes,
	strokeLayers,
	strokeMismatch,
	type Rgb,
} from './outline-reference.ts';
import { PROPOSAL } from './proposal-look.ts';

/** The verdicts as rows of characters: `#` inside, `.` outside, `?` an edge. */
function picture(verdicts: Uint8Array, width: number): string[] {
	const rows: string[] = [];
	for (let y = 0; y < verdicts.length / width; y += 1)
		rows.push(
			[...verdicts.subarray(y * width, (y + 1) * width)]
				.map((v) => (v === INSIDE ? '#' : v === EDGE ? '?' : '.'))
				.join(''),
		);
	return rows;
}

describe('the outline reference', () => {
	it("puts a box's edges in its stroke with square corners, and leaves its inside and outside out", () => {
		const box = { kind: 'box' as const, cx: 4, cy: 4, hw: 2, hh: 2 };
		expect(
			picture(referenceStrokes([box], 0.75, { left: 0, top: 0, width: 8, height: 8 }), 8),
		).toEqual([
			'........',
			'.######.',
			'.######.',
			'.##..##.',
			'.##..##.',
			'.######.',
			'.######.',
			'........',
		]);
	});

	it("rounds a line's caps: past its end only the pixels within half the stroke of the end are in it", () => {
		const line = { kind: 'path' as const, points: [2, 4, 6, 4], closed: false };
		expect(
			picture(referenceStrokes([line], 1.2, { left: 0, top: 2, width: 9, height: 4 }), 9),
		).toEqual(['.........', '.######..', '.######..', '.........']);
		// A pixel a pixel past the end along the line and a pixel off it: within a square cap's reach (1.2 each way),
		// past a round one's (1.41).
		const past = { kind: 'path' as const, points: [2.5, 4.5, 6.5, 4.5], closed: false };
		const corner = referenceStrokes([past], 1.2, { left: 1, top: 3, width: 1, height: 1 });
		expect([...corner]).toEqual([OUTSIDE]);
	});

	it('closes a polygon with a segment from its last point to its first', () => {
		const open = { kind: 'path' as const, points: [1, 1, 7, 1, 7, 7], closed: false };
		const closed = { ...open, closed: true };
		const diagonal = { left: 3, top: 3, width: 1, height: 1 };
		expect([...referenceStrokes([open], 0.75, diagonal)]).toEqual([OUTSIDE]);
		expect([...referenceStrokes([closed], 0.75, diagonal)]).toEqual([INSIDE]);
	});

	it('counts a pixel centre on the stroke edge as either, and every other disagreement by where it is, and a pixel drawn twice anywhere', () => {
		// A line along y = 4 with a stroke half a pixel wide: the centres at y = 3.5 and 4.5 lie on its edge.
		const line = { kind: 'path' as const, points: [0, 4, 4, 4], closed: false };
		const reference = referenceStrokes([line], 0.5, { left: 0, top: 2, width: 4, height: 4 });
		expect(picture(reference, 4)).toEqual(['....', '????', '????', '....']);

		const drawn = Array.from(reference, (v): number => (v === INSIDE ? 1 : 0));
		drawn[1] = 1;
		drawn[4] = 1;
		drawn[5] = 2;
		expect(strokeMismatch(reference, drawn, 4)).toEqual({
			missing: [],
			extra: [[1, 0]],
			twice: [[1, 1]],
		});
		const box = { kind: 'box' as const, cx: 2, cy: 2, hw: 1, hh: 1 };
		const solid = referenceStrokes([box], 0.75, { left: 0, top: 0, width: 4, height: 4 });
		const inside = solid.filter((v) => v === INSIDE).length;
		expect(inside).toBeGreaterThan(0);
		expect(strokeMismatch(solid, new Array<number>(16).fill(0), 4).missing).toHaveLength(inside);
		expect(() => strokeMismatch(solid, [], 4)).toThrow(TypeError);
	});

	it('tells what edges a stroke from the stroke and the page', () => {
		const line = { kind: 'path' as const, points: [0, 4, 9, 4], closed: false };
		const region = { left: 2, top: 0, width: 1, height: 8 };
		const [strokes, outer] = [0.75, 1.75].map((half) => referenceStrokes([line], half, region));
		expect(picture(referenceCasing(outer!, strokes!), 1).join('')).toBe('..#..#..');
		const [white, purple, grey]: Rgb[] = [
			[255, 255, 255],
			[162, 125, 248],
			[128, 128, 128],
		];
		expect(strokeLayers([white!, grey!, purple!], white!, purple!, 0.8, grey)).toEqual([
			0,
			CASING,
			1,
		]);
	});

	it('reads how many layers of a translucent stroke a pixel shows, a faint fill under it or not', () => {
		const white: Rgb = [255, 255, 255];
		// Blue at 0.8 over white, once and twice; a fill of 8 % of it alone, and under one layer.
		const blue = [59, 130, 246];
		const over = (under: Rgb, alpha: number): Rgb =>
			under.map((v, k) => alpha * blue[k]! + (1 - alpha) * v) as unknown as Rgb;
		const once = over(white, 0.8);
		const filled = over(white, 0.08);
		expect(
			strokeLayers([white, once, over(once, 0.8), filled, over(filled, 0.8)], white, once, 0.8),
		).toEqual([0, 1, 2, 0, 1]);
	});
});

describe('a proposal’s outline', () => {
	const WHITE: Rgb = [255, 255, 255];
	const BLACK: Rgb = [0, 0, 0];
	/** The palette's class colours (`#lib/canvas/classes.ts`). */
	const CLASSES: Rgb[] = [
		'#e6550d',
		'#3182bd',
		'#31a354',
		'#c51b8a',
		'#8c6d31',
		'#756bb1',
		'#17becf',
		'#d62728',
		'#636363',
		'#bcbd22',
	].map((hex) => [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16)) as unknown as Rgb);

	it('reads past 3:1 over white and over black, feathered, wherever its edge falls on the pixel grid, at a device pixel ratio of 1 and 2', () => {
		const worst: Record<string, number> = {};
		// Outlines of 1 to 2 CSS pixels, the canvas's 2 among them.
		for (const strokePx of [1, 1.5, 2])
			for (const dpr of [1, 2])
				for (const background of [WHITE, BLACK])
					for (const rgb of CLASSES)
						for (let step = 0; step < 20; step += 1) {
							const pixels = proposalCrossSection(
								PROPOSAL,
								{ strokePx, dpr, offset: step / 20 },
								rgb,
								background,
							);
							const best = Math.max(...pixels.map((pixel) => contrast(pixel, background)));
							const key = `${strokePx} px at dpr ${dpr} over ${background === WHITE ? 'white' : 'black'}`;
							worst[key] = Math.min(worst[key] ?? Infinity, best);
						}
		for (const ratio of Object.values(worst)) expect(ratio).toBeGreaterThanOrEqual(3);
	});
});
