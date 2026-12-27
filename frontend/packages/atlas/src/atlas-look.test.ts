import { describe, expect, it } from 'vitest';
import { litLook, pointLook } from './atlas-look.ts';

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

	it('draws those that stand back fainter than the rest in a crowd, and as strong once each is read by itself', () => {
		expect(pointLook(100_000, AREA, 1).back).toBeLessThan(0.5);
		expect(pointLook(100_000, AREA, 16).back).toBe(1);
		expect(pointLook(60, AREA, 1).back).toBe(1);
	});

	it('draws a hundred lit among a million as a few points are drawn, and most of them as the rest', () => {
		const million = pointLook(1_000_000, AREA, 1);
		const few = litLook(100, AREA, 1, million);

		expect(few.size).toBeGreaterThan(million.size * 2);
		expect(few.opacity).toBe(1);
		expect(litLook(900_000, AREA, 1, million).size).toBe(million.size);
	});
});
