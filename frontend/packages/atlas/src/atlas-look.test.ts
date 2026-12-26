import { describe, expect, it } from 'vitest';
import { DENSITY_FROM, densityOpacity, pointLook } from './atlas-look.ts';

const AREA = 1000 * 600;

describe('how large and how solid a point is drawn', () => {
	it('draws a few points large and whole, and a million as fine grain that only builds up where they crowd', () => {
		const few = pointLook(11, AREA, 1);
		const million = pointLook(1_000_000, AREA, 1);

		expect(few.size).toBeGreaterThanOrEqual(10);
		expect(few.opacity).toBe(1);
		expect(million.size).toBeLessThanOrEqual(2.5);
		expect(million.opacity).toBeLessThan(0.5);
	});

	it('grows the grain as the reader zooms in, and never past the size of a few points', () => {
		const sizes = [1, 2, 4, 8, 16, 1000].map((zoom) => pointLook(100_000, AREA, zoom).size);

		expect(sizes).toEqual([...sizes].sort((a, b) => a - b));
		expect(sizes[2]!).toBeGreaterThan(sizes[0]!);
		expect(sizes.at(-1)).toBe(pointLook(3, AREA, 1).size);
	});
});

describe('the density under the points', () => {
	it('is for a map with enough points to have a shape', () => {
		expect(densityOpacity(DENSITY_FROM - 1, 1)).toBe(0);
		expect(densityOpacity(DENSITY_FROM, 1)).toBe(1);
	});

	it('gives way as the reader zooms in to the points themselves', () => {
		expect(densityOpacity(100_000, 2)).toBe(1);
		expect(densityOpacity(100_000, 5)).toBeLessThan(1);
		expect(densityOpacity(100_000, 40)).toBe(0);
	});
});
