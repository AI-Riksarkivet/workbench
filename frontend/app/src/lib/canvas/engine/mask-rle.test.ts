import { describe, expect, it } from 'vitest';
import { countsBytes, decodeCounts, encodeMask, maskCoverage, maskPicture } from './mask-rle.ts';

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
		const picture = maskPicture(long ?? [], 300, 300);
		expect([picture?.[(10 * 300 + 5) * 4 + 3], picture?.[(9 * 300 + 5) * 4 + 3]]).toEqual([255, 0]);
	});

	it('reads nothing from a string that is not counts, or counts that do not cover the size', () => {
		expect(decodeCounts(countsBytes('data:image/png'))).toBeNull();
		expect(decodeCounts(countsBytes('0`'))).toBeNull(); // ends inside a number
		expect(decodeCounts(countsBytes('ooooooo0'))).toBeNull(); // more groups than a count takes
		expect(maskCoverage([1, 2], 1, 2)).toBeNull();
		expect(maskCoverage([0, 1], 0, 1)).toBeNull();
		expect(maskPicture([0, 8193], 1, 8193)).toBeNull();
	});
});
