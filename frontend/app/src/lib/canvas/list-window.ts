/**
 * Which entries of a long list are drawn: those in its scrolled view and `overscan` more on each side, from the entries'
 * heights (each measured once drawn, an estimate until then). The list draws only these, with the space of the rest
 * above and below them, so a list of thousands costs what its view shows.
 */

/** Each entry's top, and the list's height at the end: `offsets[i]` is where entry `i` starts. */
export function offsetsOf(count: number, height: (i: number) => number): Float64Array {
	const offsets = new Float64Array(count + 1);
	for (let i = 0; i < count; i += 1) offsets[i + 1] = offsets[i]! + height(i);
	return offsets;
}

/** The entry at `y`: the last whose top is at or above it. */
function entryAt(offsets: Float64Array, y: number): number {
	let lo = 0;
	let hi = offsets.length - 2;
	if (hi < 0) return 0;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (offsets[mid]! <= y) lo = mid;
		else hi = mid - 1;
	}
	return lo;
}

/** The entries drawn for a view `height` tall scrolled to `top`: `first` to `end`, `end` not drawn. */
export function windowOf(
	offsets: Float64Array,
	top: number,
	height: number,
	overscan: number,
): { first: number; end: number } {
	const count = offsets.length - 1;
	if (count <= 0) return { first: 0, end: 0 };
	const first = Math.max(0, entryAt(offsets, top) - overscan);
	const end = Math.min(count, entryAt(offsets, top + Math.max(height, 0)) + 1 + overscan);
	return { first, end };
}
