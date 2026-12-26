/**
 * What a map's camera opens on and a fit goes back to, the pure part: the box of all but the strays. A projection leaves a
 * few points far from every other, and a camera that shows them all shows the rest as a blot in the middle.
 */
import type { Box } from '@workbench/arrow/chunks';

/** The fewest points strays are told among: in a smaller map each point is worth seeing. */
const FEWEST = 400;
/** The most points read to tell them, spread evenly over the rest. */
const READ = 40_000;
/** The cells across the middle nine tenths of the points that they are counted in. */
const CELLS = 16;
/** The share of the points in a cell and those round it from which they are a crowd, and at least how many. */
const CROWDED = 1 / 1000;
const CROWDED_LEAST = 4;
/** The share of the points that crowds joined to one another hold, for them to be a part of the map: fewer, apart from
 *  the rest, are strays as a lone point is (a line said a hundred times is a hundred points in one place). */
const PART = 1 / 50;
/** How much wider or higher the strays must make the map for the camera to open without them. */
const WIDER = 1.3;

/** The box to open on of points that lie in `whole`: all of it, or that of every point but the strays. `drawn`, the points
 *  that count, is all of them where it is null. */
export function openingBox(
	xs: ArrayLike<number>,
	ys: ArrayLike<number>,
	whole: Box,
	drawn: Uint8Array | null = null,
	count: number = xs.length,
): Box {
	const step = Math.max(1, Math.floor(count / READ));
	const read: number[] = [];
	for (let i = 0; i < count; i += step)
		if ((drawn === null || drawn[i] === 1) && Number.isFinite(xs[i]) && Number.isFinite(ys[i]))
			read.push(i);
	if (read.length < FEWEST) return whole;

	const side =
		Math.max(
			middleOf(Float64Array.from(read, (i) => xs[i]!)),
			middleOf(Float64Array.from(read, (i) => ys[i]!)),
		) / CELLS;
	if (!(side > 0)) return whole;
	const cols = Math.ceil((whole.maxX - whole.minX) / side) + 3;
	const cellOf = (i: number): number =>
		(Math.floor((ys[i]! - whole.minY) / side) + 1) * cols +
		Math.floor((xs[i]! - whole.minX) / side) +
		1;
	const held = new Map<number, number>();
	for (const i of read) held.set(cellOf(i), (held.get(cellOf(i)) ?? 0) + 1);
	const round = [-cols - 1, -cols, -cols + 1, -1, 0, 1, cols - 1, cols, cols + 1];
	const least = Math.max(CROWDED_LEAST, read.length * CROWDED);
	const crowded = new Set(
		[...held.keys()].filter(
			(cell) => round.reduce((near, by) => near + (held.get(cell + by) ?? 0), 0) >= least,
		),
	);
	const kept = new Set<number>();
	for (const from of crowded) {
		const joined = [from];
		crowded.delete(from);
		let holds = 0;
		for (const cell of joined) {
			holds += held.get(cell)!;
			for (const by of round) if (crowded.delete(cell + by)) joined.push(cell + by);
		}
		if (holds >= read.length * PART) for (const cell of joined) kept.add(cell);
	}
	if (kept.size === 0) return whole;
	const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
	for (const i of read) {
		if (!kept.has(cellOf(i))) continue;
		box.minX = Math.min(box.minX, xs[i]!);
		box.minY = Math.min(box.minY, ys[i]!);
		box.maxX = Math.max(box.maxX, xs[i]!);
		box.maxY = Math.max(box.maxY, ys[i]!);
	}
	const much = (all: number, most: number): boolean => all > most * WIDER;
	return much(whole.maxX - whole.minX, box.maxX - box.minX) ||
		much(whole.maxY - whole.minY, box.maxY - box.minY)
		? box
		: whole;
}

/** How far the middle nine tenths of `values` reach. */
function middleOf(values: Float64Array): number {
	values.sort();
	return values[Math.floor(values.length * 0.95)]! - values[Math.floor(values.length * 0.05)]!;
}
