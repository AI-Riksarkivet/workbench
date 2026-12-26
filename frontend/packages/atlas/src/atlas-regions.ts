/**
 * Where the groups of a map's points (its clusters, its topics, a category's values) lie, the pure part: for each, the
 * middle of its densest crowd, which its name stands at, and the region that crowd fills, which a reader goes to. A
 * group's mean would not do: a group in two places has its mean between them, over another group or over nothing.
 */
import type { Box } from '@workbench/arrow/chunks';

/** Where a group of points lies, in data units. */
export interface GroupPlace {
	/** The middle of its densest crowd. */
	x: number;
	y: number;
	/** How many points it has, wherever they lie. */
	count: number;
	/** The region its crowd fills, and how far the points there lie from the middle: their root mean square distance. */
	box: Box;
	spread: number;
	/** The point of it nearest that middle. */
	nearest: number;
}

/** The cells along the longer side of the map that a crowd is looked for in. */
const CELLS = 96;
/** The most points read to find them, spread evenly over the rest, each standing for those left out beside it: a crowd is
 *  as well seen in them, and a million points would hold the page up. */
const READ = 160_000;
/** The most groups given a place, the largest first: far more than a view has room to name. */
const PLACED = 512;
/** The share of a crowd's height down to which the points round it are still of its region. */
const FOOT = 0.15;
/** The least share of its points a group's region holds, and the most of the map it reaches over, for the group to have
 *  one at all: a few of a scattered group's points that happen to lie together are no region of its. */
const HELD = 0.3;
const REACHES = 0.75;

/** The cells round one that a crowd is counted over: fewer points need more room to be a crowd. */
const roundOf = (count: number): number =>
	Math.min(8, Math.max(1, Math.ceil(20 / Math.sqrt(count))));

/** The points of each group one after another: the `n`th group's are `order[starts[n]]` up to `order[starts[n + 1]]`. */
function byGroup(
	codes: ArrayLike<number>,
	cellOf: Int32Array,
	step: number,
): {
	groups: number[];
	starts: number[];
	order: Uint32Array;
} {
	const at = new Map<number, number>();
	const counts: number[] = [];
	const groupOf = new Int32Array(codes.length).fill(-1);
	let [code, group] = [-1, -1];
	for (let i = 0; i < codes.length; i += step) {
		const c = codes[i]!;
		if (c < 0 || cellOf[i]! < 0) continue;
		// Points of one group often follow each other: the last one's is kept at hand.
		if (c !== code) {
			code = c;
			const known = at.get(c);
			group = known ?? counts.push(0) - 1;
			if (known === undefined) at.set(c, group);
		}
		groupOf[i] = group;
		counts[group]! += 1;
	}
	const starts = [0];
	for (const n of counts) starts.push(starts.at(-1)! + n);
	const next = starts.slice();
	const order = new Uint32Array(starts.at(-1)!);
	for (let i = 0; i < codes.length; i += step)
		if (groupOf[i]! >= 0) order[next[groupOf[i]!]!++] = i;
	return { groups: [...at.keys()], starts, order };
}

/**
 * Each group's place among the points of `codes` (a negative one is noise and has none) that lie in `within`, the largest
 * {@link PLACED} groups', by its code; none for a group scattered over the map. `weigh` is how many rows each point
 * stands for, 0 for one not drawn; every one stands for one where it is null.
 */
export function groupPlaces(
	codes: ArrayLike<number>,
	xs: ArrayLike<number>,
	ys: ArrayLike<number>,
	within: Box,
	weigh: ArrayLike<number> | null = null,
): Map<number, GroupPlace> {
	const step = Math.max(1, Math.floor(codes.length / READ));
	const weightOf = (i: number): number => step * (weigh === null ? 1 : weigh[i]!);
	const [wide, high] = [within.maxX - within.minX, within.maxY - within.minY];
	const side = Math.max(wide, high) / CELLS || 1;
	const cols = Math.max(1, Math.ceil(wide / side));
	const rows = Math.max(1, Math.ceil(high / side));
	// Each point's cell, and how much lies in every cell, summed from the first so any square of them is four lookups.
	const cellOf = new Int32Array(codes.length).fill(-1);
	const summed = new Float64Array((cols + 1) * (rows + 1));
	for (let i = 0; i < codes.length; i += step) {
		const [x, y, w] = [xs[i]!, ys[i]!, weightOf(i)];
		if (codes[i]! < 0 || !(w > 0)) continue;
		if (!(x >= within.minX && x <= within.maxX && y >= within.minY && y <= within.maxY)) continue;
		const cx = Math.min(cols - 1, Math.floor((x - within.minX) / side));
		const cy = Math.min(rows - 1, Math.floor((y - within.minY) / side));
		cellOf[i] = cy * cols + cx;
		summed[(cy + 1) * (cols + 1) + cx + 1]! += w;
	}
	for (let cy = 1; cy <= rows; cy++)
		for (let cx = 1; cx <= cols; cx++) {
			const at = cy * (cols + 1) + cx;
			summed[at]! += summed[at - 1]! + summed[at - cols - 1]! - summed[at - cols - 2]!;
		}
	const allRound = (cx: number, cy: number, round: number): number => {
		const [left, right] = [Math.max(0, cx - round), Math.min(cols, cx + round + 1)];
		const [top, bottom] = [
			Math.max(0, cy - round) * (cols + 1),
			Math.min(rows, cy + round + 1) * (cols + 1),
		];
		return (
			summed[bottom + right]! - summed[top + right]! - summed[bottom + left]! + summed[top + left]!
		);
	};

	const { groups, starts, order } = byGroup(codes, cellOf, step);
	const size = (n: number): number => starts[n + 1]! - starts[n]!;
	const largest = groups
		.map((_, n) => n)
		.sort((a, b) => size(b) - size(a))
		.slice(0, PLACED);
	const places = new Map<number, GroupPlace>();
	const own = new Float64Array(cols * rows);
	const crowd = new Float64Array(cols * rows);
	const region = new Uint8Array(cols * rows);
	for (const n of largest) {
		const points = order.subarray(starts[n]!, starts[n + 1]!);
		const round = roundOf(points.length);
		const held: number[] = [];
		let all = 0;
		for (const i of points) {
			const w = weightOf(i);
			if (own[cellOf[i]!] === 0) held.push(cellOf[i]!);
			own[cellOf[i]!]! += w;
			all += w;
		}
		// How many of the group lie round each cell near one of its own.
		const near: number[] = [];
		for (const cell of held) {
			const [cx, cy] = [cell % cols, Math.floor(cell / cols)];
			for (let y = Math.max(0, cy - round); y <= Math.min(rows - 1, cy + round); y++)
				for (let x = Math.max(0, cx - round); x <= Math.min(cols - 1, cx + round); x++) {
					if (crowd[y * cols + x] === 0) near.push(y * cols + x);
					crowd[y * cols + x]! += own[cell]!;
				}
		}
		// Its crowd is where many of it lie and few of any other group, so a name stands on its own group.
		let [peak, best] = [held[0]!, 0];
		for (const cell of held) {
			const own = crowd[cell]!;
			const score = own * (own / allRound(cell % cols, Math.floor(cell / cols), round));
			if (score > best) [peak, best] = [cell, score];
		}
		// The region: what is joined to it and still a crowd beside it.
		const least = crowd[peak]! * FOOT;
		const joined = [peak];
		region[peak] = 1;
		for (const cell of joined) {
			const [cx, cy] = [cell % cols, Math.floor(cell / cols)];
			for (let y = Math.max(0, cy - 1); y <= Math.min(rows - 1, cy + 1); y++)
				for (let x = Math.max(0, cx - 1); x <= Math.min(cols - 1, cx + 1); x++) {
					const next = y * cols + x;
					if (region[next] === 1 || crowd[next]! < least) continue;
					region[next] = 1;
					joined.push(next);
				}
		}
		const place = placeIn(points, peak, round);
		if (place !== null && (groups.length === 1 || !scattered(place, all)))
			places.set(groups[n]!, { ...place.of, count: Math.round(all) });
		for (const cell of held) own[cell] = 0;
		for (const cell of near) crowd[cell] = 0;
		for (const cell of joined) region[cell] = 0;
	}
	return places;

	function scattered({ of, holds }: { of: { box: Box }; holds: number }, all: number): boolean {
		const { minX, minY, maxX, maxY } = of.box;
		return holds < all * HELD || (maxX - minX > wide * REACHES && maxY - minY > high * REACHES);
	}

	/** The region's own middle, reach and box, from the points of it that lie there. */
	function placeIn(points: Uint32Array, peak: number, round: number) {
		const there = points.filter((i) => region[cellOf[i]!] === 1);
		if (there.length === 0) return null;
		const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
		for (const i of there) {
			box.minX = Math.min(box.minX, xs[i]!);
			box.minY = Math.min(box.minY, ys[i]!);
			box.maxX = Math.max(box.maxX, xs[i]!);
			box.maxY = Math.max(box.maxY, ys[i]!);
		}
		// From the crowd's top to the middle of what lies round it, and again from there: it settles on the crowd's middle,
		// not on the cell that happened to hold the most.
		let x = within.minX + ((peak % cols) + 0.5) * side;
		let y = within.minY + (Math.floor(peak / cols) + 0.5) * side;
		const reach =
			Math.max(round + 0.5, (0.2 * Math.max(box.maxX - box.minX, box.maxY - box.minY)) / side) *
			side;
		for (let step = 0; step < 6; step++) {
			const middle = meanOf(there, x, y, reach);
			if (middle === null) break;
			[x, y] = middle;
		}
		let [holds, squares] = [0, 0];
		let [nearest, least] = [there[0]!, Infinity];
		for (const i of there) {
			const w = weightOf(i);
			holds += w;
			const far = (xs[i]! - x) ** 2 + (ys[i]! - y) ** 2;
			squares += w * far;
			if (far < least) [nearest, least] = [i, far];
		}
		return { of: { x, y, box, spread: Math.sqrt(squares / holds), nearest }, holds };
	}

	function meanOf(
		points: Uint32Array,
		x: number,
		y: number,
		reach: number,
	): [number, number] | null {
		let [n, sumX, sumY] = [0, 0, 0];
		for (const i of points) {
			if (Math.abs(xs[i]! - x) > reach || Math.abs(ys[i]! - y) > reach) continue;
			const w = weightOf(i);
			n += w;
			sumX += w * xs[i]!;
			sumY += w * ys[i]!;
		}
		return n === 0 ? null : [sumX / n, sumY / n];
	}
}
