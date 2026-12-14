/**
 * A brush mask as run lengths: how label format 4 holds a raster mask (`docs/PUBLISHED-LABELS.md` § Masks), the same
 * codec as the annotator's `annotator.projects.masks`, COCO's (pycocotools' `maskApi.c`, `rleEncode` and `rleToString`):
 *
 * - a mask is a picture of `height` rows and `width` columns, each pixel in it or not;
 * - its counts are the lengths of the runs of equal pixels in column-major order, the first run of pixels not in it (0
 *   when the first pixel is), alternating from there, summing to `height * width`;
 * - they are written as COCO's compressed string: each count past the third as its difference from the count two before
 *   it, each number in 5-bit groups, least significant first, a group a character `48 + group`, bit 5 set while more
 *   groups of the number follow and bit 4 the sign of the last.
 *
 * Every number fits a 32-bit integer: a side is at most {@link MAX_MASK_SIDE}, so a count is at most 2^26.
 */

/** The most rows or columns a mask has: WebGPU's default `maxTextureDimension2D`, as the annotator holds it. */
export const MAX_MASK_SIDE = 8192;

/** The character a 6-bit group is written as: `'0'` plus the group. */
const ZERO = 48;
/** The most groups one number takes: a difference of two counts is below 2^27, which six groups hold with its sign. */
const MOST_GROUPS = 6;

/** A painted raster (RGBA, row-major, `width * height` pixels) as COCO's compressed counts of the pixels whose alpha
 *  is not zero: every pixel the brush touched, its anti-aliased edge among them, as format 3 published a mask
 *  (`docs/PUBLISHED-LABELS.md` § Masks). */
export function encodeMask(rgba: ArrayLike<number>, width: number, height: number): string {
	const counts: number[] = [];
	let inside = false;
	let run = 0;
	for (let col = 0; col < width; col += 1) {
		for (let row = 0; row < height; row += 1) {
			const covered = rgba[(row * width + col) * 4 + 3]! !== 0;
			if (covered !== inside) {
				counts.push(run);
				run = 0;
				inside = covered;
			}
			run += 1;
		}
	}
	counts.push(run);
	return encodeCounts(counts);
}

/** Run lengths as COCO's compressed string. */
function encodeCounts(counts: readonly number[]): string {
	let out = '';
	for (let i = 0; i < counts.length; i += 1) {
		let x = i > 2 ? counts[i]! - counts[i - 2]! : counts[i]!;
		let more = true;
		while (more) {
			let group = x & 0x1f;
			x >>= 5;
			more = group & 0x10 ? x !== -1 : x !== 0;
			if (more) group |= 0x20;
			out += String.fromCharCode(ZERO + group);
		}
	}
	return out;
}

/** The run lengths COCO's compressed string holds, read from `bytes[start..end]` (its UTF-8, which is its ASCII).
 *  Null when a byte is not one of the string's (48 to 111), a number takes more groups than a count can, the string ends
 *  inside a number, or a count is negative. */
export function decodeCounts(
	bytes: ArrayLike<number>,
	start = 0,
	end = bytes.length,
): number[] | null {
	const counts: number[] = [];
	let at = start;
	while (at < end) {
		let x = 0;
		let k = 0;
		let more = true;
		while (more) {
			if (at >= end || k >= MOST_GROUPS) return null;
			const c = bytes[at]! - ZERO;
			if (c < 0 || c > 0x3f) return null;
			x |= (c & 0x1f) << (5 * k);
			more = (c & 0x20) !== 0;
			at += 1;
			k += 1;
			if (!more && c & 0x10) x |= -1 << (5 * k);
		}
		if (counts.length > 2) x += counts[counts.length - 2]!;
		if (x < 0) return null;
		counts.push(x);
	}
	return counts;
}

/** A mask's string as its bytes, for {@link decodeCounts}. */
export function countsBytes(counts: string): Uint8Array {
	return new TextEncoder().encode(counts);
}

/** Whether `height` by `width` is a size a mask may have. */
function sized(height: number, width: number): boolean {
	return (
		Number.isInteger(height) &&
		Number.isInteger(width) &&
		height >= 1 &&
		width >= 1 &&
		height <= MAX_MASK_SIDE &&
		width <= MAX_MASK_SIDE
	);
}

/** Where {@link paintMask} writes: pixel (row, col) of a mask sets `pixels[at + floor(row / scale) * stride +
 *  floor(col / scale)]` to `value`, so a mask is painted into a larger picture at any place, and at a whole-number
 *  scale down any covered pixel marks the texel it falls in. */
export interface MaskTarget {
	pixels: Uint8Array;
	stride: number;
	at: number;
	scale: number;
	value: number;
}

/**
 * Paint the pixels a mask covers into `target`, a column's run at a time. False, having painted nothing, when the size
 * is not a mask's or the counts do not cover exactly `height * width` pixels.
 */
export function paintMask(
	counts: readonly number[],
	height: number,
	width: number,
	{ pixels, stride, at, scale, value }: MaskTarget,
): boolean {
	if (!sized(height, width)) return false;
	let total = 0;
	for (const n of counts) total += n;
	if (total !== height * width) return false;
	let row = 0;
	let col = 0;
	for (let r = 0; r < counts.length; r += 1) {
		let n = counts[r]!;
		if (r % 2 === 0) {
			// A run outside the mask moves down its columns without a pixel to paint.
			const to = row + n;
			col += Math.floor(to / height);
			row = to % height;
			continue;
		}
		while (n > 0) {
			const run = Math.min(n, height - row);
			const column = at + Math.floor(col / scale);
			for (let k = row; k < row + run; k += 1)
				pixels[column + Math.floor(k / scale) * stride] = value;
			n -= run;
			row += run;
			if (row === height) {
				row = 0;
				col += 1;
			}
		}
	}
	return true;
}

/** The pixels a mask covers, row-major, 1 where covered; null when the counts are not a mask of this size. */
export function maskCoverage(
	counts: readonly number[],
	height: number,
	width: number,
): Uint8Array | null {
	if (!sized(height, width)) return null;
	const pixels = new Uint8Array(height * width);
	const target = { pixels, stride: width, at: 0, scale: 1, value: 1 };
	return paintMask(counts, height, width, target) ? pixels : null;
}
