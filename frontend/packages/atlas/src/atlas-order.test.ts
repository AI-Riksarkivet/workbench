import { describe, expect, it } from 'vitest';
import { buildGrid, nearestIndex } from './atlas-grid.ts';
import { drawOrder, ST_DIMMED, ST_HIDDEN, ST_NOISE, ST_NORMAL, standsBack } from './atlas-order.ts';

describe('the order the points are drawn in', () => {
	it('puts those of no group and those left out under the rest, and leaves out what is hidden or not arrived', () => {
		const states = Uint8Array.from([
			ST_NORMAL,
			ST_NOISE,
			ST_HIDDEN,
			ST_DIMMED,
			ST_NORMAL,
			ST_NORMAL,
		]);

		const order = drawOrder(states, [
			[0, 4],
			[5, 6],
		]);

		const drawn = Array.from(order, (one) => [one & 0x3fffffff, one >>> 30]);
		expect(drawn).toEqual([
			[1, ST_NOISE],
			[3, ST_DIMMED],
			[0, ST_NORMAL],
			[5, ST_NORMAL],
		]);
	});
});

describe('the point under the pointer', () => {
	const states = [ST_NOISE, ST_NORMAL, ST_NOISE];
	const [xs, ys] = [Float32Array.from([10, 12, 90]), Float32Array.from([10, 10, 90])];
	const grid = buildGrid(xs, ys);
	const back = (i: number): boolean => standsBack(states[i]!);

	it('is the one drawn on top, of those it reaches', () => {
		expect(nearestIndex(grid, xs, ys, 10.5, 10, { back, reach: 3 })).toBe(1);
	});

	it('is the nearest where none on top is within reach', () => {
		expect(nearestIndex(grid, xs, ys, 10.5, 10, { back, reach: 1 })).toBe(0);
		expect(nearestIndex(grid, xs, ys, 89, 90, { back, reach: 3 })).toBe(2);
	});
});
