/**
 * What the layout of a graph (`./force-layout.ts`) reads in its links before it places anything: which nodes belong
 * together, how tangled the whole is, and how far apart each two are. A node is its place in the answer, and the links
 * are pairs of those, one after the other. The same graph gives the same answers every time.
 */

/**
 * The group of each node: nodes that relate to each other more than their numbers of links would have them by chance.
 * Louvain's method (Blondel and others, 2008): every node is a group of its own and moves to the one beside it that it
 * is most joined to, until none gains by moving; then the groups are joined to each other in the same way.
 */
export function groupsOf(n: number, pairs: readonly number[]): Int32Array {
	let group = Int32Array.from({ length: n }, (_, i) => i);
	/** How many links join each two of this round's groups, and how many ends of links lie within each. */
	let links = Array.from({ length: n }, () => new Map<number, number>());
	let within = new Float64Array(n);
	const join = (a: number, b: number, by: number): void => {
		links[a]!.set(b, (links[a]!.get(b) ?? 0) + by);
	};
	for (let e = 0; e < pairs.length; e += 2) {
		join(pairs[e]!, pairs[e + 1]!, 1);
		join(pairs[e + 1]!, pairs[e]!, 1);
	}
	for (;;) {
		const ends = links.map((to, i) => [...to.values()].reduce((sum, by) => sum + by, within[i]!));
		const total = [...ends];
		const moved = links.map((_, i) => i);
		for (let again = true; again;) {
			again = false;
			links.forEach((to, i) => {
				const from = moved[i]!;
				const joined = new Map([[from, 0]]);
				for (const [j, by] of to) joined.set(moved[j]!, (joined.get(moved[j]!) ?? 0) + by);
				total[from]! -= ends[i]!;
				const gain = (g: number): number => joined.get(g)! - (total[g]! * ends[i]!) / pairs.length;
				let best = from;
				// By more than rounding could make of two equal gains, or a node would go to and fro for ever.
				for (const g of joined.keys()) if (gain(g) > gain(best) + 1e-9) best = g;
				total[best]! += ends[i]!;
				moved[i] = best;
				again ||= best !== from;
			});
		}
		const kept = new Map([...new Set(moved)].map((g, i) => [g, i]));
		if (kept.size === links.length) return group;
		const into = moved.map((g) => kept.get(g)!);
		const [apart, inner] = [links, within];
		links = Array.from(kept, () => new Map());
		within = new Float64Array(kept.size);
		apart.forEach((to, i) => {
			within[into[i]!]! += inner[i]!;
			for (const [j, by] of to) {
				if (into[i] === into[j]) within[into[i]!]! += by;
				else join(into[i]!, into[j]!, by);
			}
		});
		group = group.map((g) => into[g]!);
	}
}

/** How tangled a graph is: its links past those it takes to hold it together, for each node that has any. None in a
 *  chain or a tree, whose shape shows itself; one where each node is joined to four others. */
export function tangleOf(n: number, pairs: readonly number[]): number {
	const above = Int32Array.from({ length: n }, (_, i) => i);
	const top = (node: number): number => {
		let i = node;
		while (above[i] !== i) i = above[i] = above[above[i]!]!;
		return i;
	};
	let spare = 0;
	for (let e = 0; e < pairs.length; e += 2) {
		const [a, b] = [top(pairs[e]!), top(pairs[e + 1]!)];
		if (a === b) spare += 1;
		else above[a] = b;
	}
	return spare / Math.max(1, new Set(pairs).size);
}

/** The most nodes of each connected part that the others' distances are measured from. */
const PIVOTS = 60;
/** How many times every distance is drawn nearer to what it should be. */
const ROUNDS = 15;

/** Two nodes and how many links lie between them. */
type Distance = readonly [a: number, b: number, links: number];

/** The distance between every node and at most PIVOTS others of its connected part, each of those the furthest from the
 *  ones before it; and between each two nodes a link joins. */
function distances(n: number, pairs: readonly number[]): Distance[] {
	const beside: number[][] = Array.from({ length: n }, () => []);
	const found: Distance[] = [];
	for (let e = 0; e < pairs.length; e += 2) {
		const [a, b] = [pairs[e]!, pairs[e + 1]!];
		beside[a]!.push(b);
		beside[b]!.push(a);
		found.push([a, b, 1]);
	}
	/** How far each node is from the nearest one measured from: 0 for one of them. */
	const nearest = new Float64Array(n).fill(Infinity);
	for (let first = 0; first < n; first++) {
		let from = nearest[first] === Infinity ? first : -1;
		for (let k = 0; k < PIVOTS && from !== -1; k++) {
			nearest[from] = 0;
			let furthest = -1;
			const reached = new Map([[from, 0]]);
			for (const [i, links] of reached) {
				for (const j of beside[i]!) if (!reached.has(j)) reached.set(j, links + 1);
				if (nearest[i] === 0) continue;
				found.push([from, i, links]);
				nearest[i] = Math.min(nearest[i]!, links);
				if (furthest === -1 || nearest[i]! > nearest[furthest]!) furthest = i;
			}
			from = furthest;
		}
	}
	return found;
}

/**
 * Where the nodes stand when each two are as far apart as the links between them, `step` for each: the distances drawn
 * right one at a time, in a random order, each time by less (Zheng, Pawar and Goodman, "Graph drawing by stochastic
 * gradient descent", 2019). The forces only mend what is near, and what they start on the wrong side of the rest stays
 * there; started from here, it is on the right one.
 */
export function spreadOut(
	n: number,
	pairs: readonly number[],
	step: number,
): { x: Float64Array; y: Float64Array } {
	let seed = 7;
	/** A number from 0 up to `under`, the same ones in the same order every time. */
	const random = (under: number): number => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return (seed / 2 ** 32) * under;
	};
	const x = Float64Array.from({ length: n }, () => random(10 * step));
	const y = Float64Array.from({ length: n }, () => random(10 * step));
	const held = distances(n, pairs);
	for (let k = held.length - 1; k > 0; k--) {
		const other = Math.floor(random(k + 1));
		[held[k], held[other]] = [held[other]!, held[k]!];
	}
	// Flat, in the order they are drawn: a graph at its cap holds ninety thousand of them.
	const flat = Uint32Array.from(held.flat());
	const furthest = held.reduce((most, [, , links]) => Math.max(most, links), 1);
	for (let round = 0; round < ROUNDS; round++) {
		// From the whole way for every distance to a tenth of it for a single link and less for a longer one.
		const by = furthest ** 2 * (0.1 / furthest ** 2) ** (round / (ROUNDS - 1));
		for (let k = 0; k < flat.length; k += 3) {
			const [a, b, links] = [flat[k]!, flat[k + 1]!, flat[k + 2]!];
			const [dx, dy] = [x[a]! - x[b]!, y[a]! - y[b]!];
			const apart = Math.max(1e-3, Math.sqrt(dx * dx + dy * dy));
			const move = (Math.min(1, by / (links * links)) * (1 - (links * step) / apart)) / 2;
			x[a]! -= dx * move;
			y[a]! -= dy * move;
			x[b]! += dx * move;
			y[b]! += dy * move;
		}
	}
	return { x, y };
}
