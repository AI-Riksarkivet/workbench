/**
 * What is read of a million points' codes each time more of them are shown: how many carry each code, and the colour
 * each is drawn in. Codes are small whole numbers in practice (a cluster's id, a category's place among its labels), so
 * they are counted and looked up in an array, which costs a point about a nanosecond where a map costs ten to forty.
 */

/** The widest span of codes an array is laid over; a wider one is counted in a map. */
const WIDEST = 1 << 20;

/** The least code and how many there are from it to the greatest; none for no codes. */
function spanOf(codes: ArrayLike<number>): { least: number; wide: number } {
	let [least, most] = [Infinity, -Infinity];
	for (let i = 0; i < codes.length; i++) {
		const code = codes[i]!;
		if (code < least) least = code;
		if (code > most) most = code;
	}
	return { least, wide: codes.length === 0 ? 0 : most - least + 1 };
}

/** How many of the points carry each code, over those `visible` names (null: every one) and, where a map holds places for
 *  points it has not read, those `loaded` marks as there. */
export function tally(
	codes: ArrayLike<number>,
	visible: ReadonlySet<number> | null = null,
	loaded: Uint8Array | null = null,
): Map<number, number> {
	const counts = new Map<number, number>();
	const there = (i: number): boolean => loaded === null || loaded[i] === 1;
	if (visible !== null) {
		for (const i of visible) {
			const code = codes[i];
			if (code !== undefined && there(i)) counts.set(code, (counts.get(code) ?? 0) + 1);
		}
		return counts;
	}
	const { least, wide } = spanOf(codes);
	if (wide > WIDEST) {
		for (let i = 0; i < codes.length; i++)
			if (there(i)) counts.set(codes[i]!, (counts.get(codes[i]!) ?? 0) + 1);
		return counts;
	}
	const held = new Uint32Array(wide);
	for (let i = 0; i < codes.length; i++) if (there(i)) held[codes[i]! - least]! += 1;
	held.forEach((n, at) => n > 0 && counts.set(at + least, n));
	return counts;
}

/** How many of the points carry each pair of codes, `a * wide + b` with `b` under `wide`; a negative `a` counts none. */
export function tallyPairs(
	a: ArrayLike<number>,
	b: ArrayLike<number>,
	wide: number,
): Map<number, number> {
	const pairs = new Float64Array(a.length);
	for (let i = 0; i < a.length; i++) pairs[i] = a[i]! < 0 ? -1 : a[i]! * wide + b[i]!;
	const counts = tally(pairs);
	counts.delete(-1);
	return counts;
}

/** A colour as the four bytes a point's vertex holds, read as one number. */
export type Packed = number;

export const packed = ({ r, g, b }: { r: number; g: number; b: number }): Packed =>
	(255 << 24) | (b << 16) | (g << 8) | r;

/** Each point's colour, `colourOf` asked once a code. */
export function paint(codes: ArrayLike<number>, colourOf: (code: number) => Packed): Uint32Array {
	const colours = new Uint32Array(codes.length);
	const { least, wide } = spanOf(codes);
	if (wide > WIDEST) {
		const of = new Map([...tally(codes).keys()].map((code) => [code, colourOf(code)]));
		for (let i = 0; i < codes.length; i++) colours[i] = of.get(codes[i]!)!;
		return colours;
	}
	const of = Uint32Array.from({ length: wide }, (_, at) => colourOf(at + least));
	for (let i = 0; i < codes.length; i++) colours[i] = of[codes[i]! - least]!;
	return colours;
}
