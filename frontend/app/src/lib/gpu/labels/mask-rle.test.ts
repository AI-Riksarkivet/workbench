import { describe, expect, it } from 'vitest';
import { countsBytes, decodeCounts, encodeMask, maskCoverage, paintMask } from './mask-rle.ts';

/** A 5 x 7 mask and its compressed counts as pycocotools 2.0.11 writes them (`mask.encode`, measured 2026-12-10). */
const PAINTED = [
	[0, 0, 0, 0, 0, 0, 1],
	[0, 1, 1, 0, 0, 0, 0],
	[0, 1, 1, 0, 1, 0, 0],
	[0, 1, 1, 0, 0, 0, 0],
	[1, 1, 1, 1, 1, 1, 1],
];
const PAINTED_COUNTS = '4113003MN0O031OO';
/** A 300 x 300 mask with runs past one 5-bit group and differences below zero, as pycocotools writes it. */
const LONG_COUNTS = 'V_1h8d00Rah1[GggTO';
const LONG_RUNS = [1510, 280, 20, 280, 57910, 3, 29997];

describe('a mask as run lengths', () => {
	it('encodes a painted raster as pycocotools does, a pixel in it where its alpha is not zero', () => {
		const rgba = new Uint8ClampedArray(5 * 7 * 4);
		PAINTED.flat().forEach((inked, i) => (rgba[i * 4 + 3] = inked ? 1 : 0));

		expect(encodeMask(rgba, 7, 5)).toBe(PAINTED_COUNTS);
	});

	it("decodes pycocotools' strings to their runs and pixels, row-major", () => {
		const counts = decodeCounts(countsBytes(PAINTED_COUNTS));
		const long = decodeCounts(countsBytes(LONG_COUNTS));

		expect(counts && [...(maskCoverage(counts, 5, 7) ?? [])]).toEqual(PAINTED.flat());
		expect(long).toEqual(LONG_RUNS);
		const covered = maskCoverage(long ?? [], 300, 300);
		expect([covered?.[10 * 300 + 5], covered?.[9 * 300 + 5]]).toEqual([1, 0]);
	});

	it('paints into a larger picture at its place, and at a scale down marks each texel any covered pixel falls in', () => {
		const counts = decodeCounts(countsBytes(PAINTED_COUNTS)) ?? [];
		// 5 x 7 at a scale of 2 is 3 x 4 texels, painted at row 1, column 2 of a 6-wide picture.
		const pixels = new Uint8Array(6 * 5);
		const target = { pixels, stride: 6, at: 6 + 2, scale: 2, value: 255 };

		expect(paintMask(counts, 5, 7, target)).toBe(true);
		const rows = Array.from({ length: 5 }, (_, r) => [...pixels.subarray(r * 6, r * 6 + 6)]);
		expect(rows).toEqual([
			[0, 0, 0, 0, 0, 0],
			[0, 0, 255, 255, 0, 255],
			[0, 0, 255, 255, 255, 0],
			[0, 0, 255, 255, 255, 255],
			[0, 0, 0, 0, 0, 0],
		]);
	});

	it('reads nothing from a string that is not counts, or counts that do not cover the size', () => {
		expect(decodeCounts(countsBytes('data:image/png'))).toBeNull();
		expect(decodeCounts(countsBytes('0`'))).toBeNull(); // ends inside a number
		expect(decodeCounts(countsBytes('ooooooo0'))).toBeNull(); // more groups than a count takes
		expect(maskCoverage([1, 2], 1, 2)).toBeNull();
		expect(maskCoverage([0, 1], 0, 1)).toBeNull();
		const pixels = new Uint8Array(4);
		expect(paintMask([0, 8193], 1, 8193, { pixels, stride: 2, at: 0, scale: 1, value: 1 })).toBe(
			false,
		);
		expect(paintMask([1, 1, 1], 2, 2, { pixels, stride: 2, at: 0, scale: 1, value: 1 })).toBe(
			false,
		);
		expect([...pixels]).toEqual([0, 0, 0, 0]);
	});
});
