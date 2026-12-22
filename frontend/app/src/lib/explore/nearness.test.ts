import { describe, expect, it } from 'vitest';
import { distanceText, nearness } from './nearness.ts';

describe('how near a neighbour is drawn', () => {
	const listed = { nearest: -3, farthest: 8 };

	it('measures cosine against its own scale, whatever is listed: 1 and past it is an empty bar', () => {
		expect([0, 0.25, 1, 1.8].map((d) => nearness('cosine', d, listed))).toEqual([1, 0.75, 0, 0]);
	});

	it('measures a squared distance from the same vector to the farthest listed', () => {
		expect([0, 2, 8].map((d) => nearness('l2', d, listed))).toEqual([1, 0.75, 0]);
	});

	it('measures a dot product from the nearest listed to the farthest, which may be below 0', () => {
		expect([-3, 2.5, 8].map((d) => nearness('dot', d, listed))).toEqual([1, 0.5, 0]);
	});

	it('fills every bar where all listed are equally near', () => {
		expect(nearness('dot', 4, { nearest: 4, farthest: 4 })).toBe(1);
	});
});

describe('a distance in words', () => {
	it('keeps a thousandth, says a large one whole, and never a negative nothing', () => {
		expect([0.12345, 12345.6, -1e-7].map(distanceText)).toEqual(['0.123', '12,346', '0.000']);
	});
});
