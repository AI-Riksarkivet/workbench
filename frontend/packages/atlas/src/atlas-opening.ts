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
/** The most of the points the camera may open without: a camera that hid more would hide a part of the map. */
const LEFT_OUT = 1 / 50;
/** How much wider or higher the strays must make the map for the camera to open without them. */
const WIDER = 1.3;

/** What a camera opens on: the box, and which of the points lie outside it. */
export interface Opening {
	box: Box;
	outside: Uint32Array;
}

/** What to open on of points that lie in `whole`: all of it, or all but the strays, at most {@link LEFT_OUT} of the points.
 *  `drawn`, the points that count, is all of them where it is null, and of those the first `count`. */
export function openingOf(
	xs: ArrayLike<number>,
	ys: ArrayLike<number>,
	whole: Box,
	drawn: Uint8Array | null = null,
	count: number = xs.length,
): Opening {
	const all = { box: whole, outside: new Uint32Array(0) };
	const step = Math.max(1, Math.floor(count / READ));
	const counts = (i: number): boolean =>
		(drawn === null || drawn[i] === 1) && Number.isFinite(xs[i]) && Number.isFinite(ys[i]);
	const read: number[] = [];
	for (let i = 0; i < count; i += step) if (counts(i)) read.push(i);
	if (read.length < FEWEST) return all;

	const side =
		Math.max(
			middleOf(Float64Array.from(read, (i) => xs[i]!)),
			middleOf(Float64Array.from(read, (i) => ys[i]!)),
		) / CELLS;
	if (!(side > 0)) return all;
	const cols = Math.ceil((whole.maxX - whole.minX) / side) + 3;
	const cells = new Map<number, { points: number; box: Box }>();
	for (const i of read) {
		const [x, y] = [xs[i]!, ys[i]!];
		const cell =
			(Math.floor((y - whole.minY) / side) + 1) * cols + Math.floor((x - whole.minX) / side) + 1;
		const held = cells.get(cell) ?? { points: 0, box: NOWHERE };
		cells.set(cell, {
			points: held.points + 1,
			box: around(held.box, { minX: x, minY: y, maxX: x, maxY: y }),
		});
	}
	const round = [-cols - 1, -cols, -cols + 1, -1, 0, 1, cols - 1, cols, cols + 1];
	const least = Math.max(CROWDED_LEAST, read.length * CROWDED);
	const crowded = new Set(
		[...cells.keys()].filter(
			(cell) => round.reduce((near, by) => near + (cells.get(cell + by)?.points ?? 0), 0) >= least,
		),
	);
	// The crowds, those joined to one another as one part, the largest first.
	const parts: { points: number; box: Box }[] = [];
	for (const from of crowded) {
		const joined = [from];
		crowded.delete(from);
		let part = { points: 0, box: NOWHERE };
		for (const cell of joined) {
			const held = cells.get(cell)!;
			part = { points: part.points + held.points, box: around(part.box, held.box) };
			for (const by of round) if (crowded.delete(cell + by)) joined.push(cell + by);
		}
		parts.push(part);
	}
	parts.sort((a, b) => b.points - a.points);
	// As many of them as it takes for the rest to be few.
	let box = NOWHERE;
	let left = read;
	for (const part of parts) {
		if (left.length <= read.length * LEFT_OUT) break;
		box = around(box, part.box);
		left = left.filter((i) => !within(box, xs[i]!, ys[i]!));
	}
	if (left.length > read.length * LEFT_OUT) return all;
	const wider = (most: number, some: number): boolean => most > some * WIDER;
	if (
		!wider(whole.maxX - whole.minX, box.maxX - box.minX) &&
		!wider(whole.maxY - whole.minY, box.maxY - box.minY)
	)
		return all;
	const outside: number[] = [];
	for (let i = 0; i < count; i++) if (counts(i) && !within(box, xs[i]!, ys[i]!)) outside.push(i);
	return { box, outside: Uint32Array.from(outside) };
}

const NOWHERE: Box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
const around = (a: Box, b: Box): Box => ({
	minX: Math.min(a.minX, b.minX),
	minY: Math.min(a.minY, b.minY),
	maxX: Math.max(a.maxX, b.maxX),
	maxY: Math.max(a.maxY, b.maxY),
});
const within = (box: Box, x: number, y: number): boolean =>
	x >= box.minX && x <= box.maxX && y >= box.minY && y <= box.maxY;

/** How far the middle nine tenths of `values` reach. */
function middleOf(values: Float64Array): number {
	values.sort();
	return values[Math.floor(values.length * 0.95)]! - values[Math.floor(values.length * 0.05)]!;
}
