import { describe, expect, it } from 'vitest';
import { easedCamera, heldOnResize, type Camera } from './camera-ease.ts';

/** Where data (x, y) is drawn, in device pixels from the canvas's middle. */
const onScreen = (c: Camera, x: number, y: number) => [(x - c.x) * c.scale, (y - c.y) * c.scale];

describe('a camera whose canvas is resized', () => {
	it('keeps every point where it was from the canvas’s top left', () => {
		const before: Camera = { x: 10, y: -4, scale: 3 };
		const [was, is] = [
			{ width: 1500, height: 800 },
			{ width: 900, height: 500 },
		];
		const after = heldOnResize(before, was, is, 1.5);
		const at = (c: Camera, size: typeof was) => [
			((7 - c.x) * c.scale) / 1.5 + size.width / 2,
			((2 - c.y) * c.scale) / 1.5 + size.height / 2,
		];

		expect(at(after, is)[0]).toBeCloseTo(at(before, was)[0]!, 6);
		expect(at(after, is)[1]).toBeCloseTo(at(before, was)[1]!, 6);
		expect(after.scale).toBe(3);
	});
});

describe('a camera easing from one view to another', () => {
	const from: Camera = { x: 0, y: 0, scale: 1 };

	it('starts where it was and ends exactly where it goes', () => {
		const to: Camera = { x: 30, y: -12, scale: 4 };
		expect(easedCamera(from, to, 0)).toEqual(from);
		expect(easedCamera(from, to, 1)).toEqual(to);
	});

	it('holds the one point both views draw in the same place still, all the way through', () => {
		// Zooming four times into (20, 8): that point is at (20, 8) on the screen before and after.
		const to: Camera = { x: 15, y: 6, scale: 4 };
		for (const t of [0.1, 0.35, 0.6, 0.9]) {
			const [x = 0, y = 0] = onScreen(easedCamera(from, to, t), 20, 8);
			expect(x).toBeCloseTo(20, 6);
			expect(y).toBeCloseTo(8, 6);
		}
	});

	it('only ever moves toward its end when the scale stays the same', () => {
		const to: Camera = { x: 100, y: 0, scale: 1 };
		const xs = [0, 0.2, 0.4, 0.6, 0.8, 1].map((t) => easedCamera(from, to, t).x);
		expect(xs).toEqual([...xs].sort((a, b) => a - b));
	});
});
