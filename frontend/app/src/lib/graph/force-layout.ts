/**
 * A graph's node positions for the WebGPU renderer (`./gpu-graph.svelte`): a d3-force layout settled before
 * it is drawn, so the nodes mount in their final places and the camera fits once, not three times while a
 * live simulation moves. Shared by the stamped knowledge graph (`./graph-explorer.svelte.ts`) and a plain
 * table's set-up graph (`#lib/dock/panels/PlainGraphPanel.svelte`).
 *
 * The connected nodes are the picture: they alone are simulated, and laid out in the shape of the canvas they are for. A node that relates to
 * nothing has no place a force could give it (it would only be pushed out into a ring around the rest), so those are
 * packed under the picture in a block of small marks, in order of their type.
 */
import {
	forceCollide,
	forceLink,
	forceManyBody,
	forceSimulation,
	forceX,
	forceY,
	type SimulationNodeDatum,
} from 'd3-force';

type SimNode = SimulationNodeDatum & { idx: number };

/** A node's diameter, CSS px, by how many nodes it relates to: the area grows with the degree, within bounds that keep
 *  an icon legible in the least connected one and the best connected one from covering its neighbours. */
const sizeOf = (degree: number): number =>
	degree === 0 ? 8 : 15 + Math.min(27, Math.sqrt(degree) * 4);

/** The space from one unconnected node to the next, and from the picture to their block. */
const PACK = 16;
const PACK_CLEAR = 56;

export interface LaidOut {
	idToIdx: Map<string, number>;
	x: Float32Array<ArrayBuffer>;
	y: Float32Array<ArrayBuffer>;
	size: Float32Array<ArrayBuffer>;
	/** How many edges drawn end at each node. */
	degree: Uint32Array<ArrayBuffer>;
	/** Index pairs of the edges whose two ends are both laid out and are two nodes. */
	edges: Uint32Array<ArrayBuffer>;
	/** Each drawn edge's row in the answer: its type and its weight are read from there. */
	edgeRow: Uint32Array<ArrayBuffer>;
	/** A graph changed in place (`layoutAround`): where each node starts from, the new ones at the node they grow out of
	 *  and the rest where they are. The camera stays unless a node falls outside what it shows. */
	from?: { x: Float32Array<ArrayBuffer>; y: Float32Array<ArrayBuffer> };
}

/** A graph's nodes as the layout reads them: columns, one entry per node. */
export interface NodeColumns {
	length: number;
	id: readonly string[];
	type: readonly string[];
}

/** A graph's edges as the layout reads them: columns, one entry per edge. */
export interface EdgeColumns {
	length: number;
	source: readonly string[];
	target: readonly string[];
}

/** The shape a graph is laid out in where its canvas is not measured: a wide panel's. */
const WIDE = 1.6;

/** Whether a canvas now `now` wide for its height is of another shape than the one a graph was laid out `was` for: by
 *  more than a quarter, so a scrollbar or a divider's nudge is not. */
export function otherShape(was: number | undefined, now: number | undefined): boolean {
	if (now === undefined) return false;
	const by = now / (was ?? WIDE);
	return Math.max(by, 1 / by) > 1.25;
}

/** Lay `nodes` out with `edges` pulling them together, both read as the answer's columns, for a canvas `aspect` times
 *  as wide as it is tall; the simulation settles synchronously (milliseconds at the few thousand nodes either graph
 *  answers). */
export function layoutGraph(nodes: NodeColumns, edges: EdgeColumns, aspect = WIDE): LaidOut {
	const { idToIdx, pairs, rows, degree } = linksOf(nodes, edges);
	const n = nodes.length;
	const x = new Float32Array(n);
	const y = new Float32Array(n);
	settle(degree, pairs, x, y, Math.min(3, Math.max(1 / 3, aspect)));
	pack(nodes.type, degree, x, y);
	return {
		idToIdx,
		x,
		y,
		size: Float32Array.from(degree, sizeOf),
		degree,
		edges: Uint32Array.from(pairs),
		edgeRow: Uint32Array.from(rows),
	};
}

/** The edges whose two ends are both among `nodes` and are two nodes, as pairs of their places there, with each one's row
 *  and how many end at each node. */
function linksOf(nodes: NodeColumns, edges: EdgeColumns) {
	const idToIdx = new Map(nodes.id.map((id, i) => [id, i]));
	const pairs: number[] = [];
	const rows: number[] = [];
	const degree = new Uint32Array(nodes.length);
	for (let e = 0; e < edges.length; e++) {
		const a = idToIdx.get(edges.source[e]!);
		const b = idToIdx.get(edges.target[e]!);
		if (a === undefined || b === undefined || a === b) continue;
		pairs.push(a, b);
		rows.push(e);
		degree[a]! += 1;
		degree[b]! += 1;
	}
	return { idToIdx, pairs, rows, degree };
}

/** The angle between one new node of a parent and the next, which fills a fan evenly however many there are. */
const TURN = Math.PI * (3 - Math.sqrt(5));

/**
 * Lay `nodes` out around those `held` has places for, which stay exactly there: a graph grown in place, whose reader
 * knows where everything is. A new node starts at the nodes it relates to, on the side of them away from the middle of
 * the graph, and settles where the rest leaves it room.
 */
export function layoutAround(
	nodes: NodeColumns,
	edges: EdgeColumns,
	held: ReadonlyMap<string, readonly [number, number]>,
): LaidOut {
	const { idToIdx, pairs, rows, degree } = linksOf(nodes, edges);
	const n = nodes.length;
	const x = new Float32Array(n);
	const y = new Float32Array(n);
	const near: number[][] = Array.from({ length: n }, () => []);
	for (let e = 0; e < pairs.length; e += 2) {
		near[pairs[e]!]!.push(pairs[e + 1]!);
		near[pairs[e + 1]!]!.push(pairs[e]!);
	}
	const placed = new Uint8Array(n);
	const fresh: number[] = [];
	let [midX, midY, count] = [0, 0, 0];
	nodes.id.forEach((id, i) => {
		const at = held.get(id);
		if (at === undefined) {
			fresh.push(i);
			return;
		}
		[x[i], y[i]] = at;
		placed[i] = 1;
		midX += at[0];
		midY += at[1];
		count += 1;
	});
	midX /= Math.max(1, count);
	midY /= Math.max(1, count);
	const from = { x: x.slice(), y: y.slice() };
	// Those beside a node with a place first, then those beside them: a path of new nodes is laid from its known end on.
	const sims = new Map<number, SimNode>();
	let waiting = fresh;
	while (waiting.length > 0) {
		const next = waiting.filter((i) => near[i]!.some((j) => placed[j] === 1));
		const now = next.length > 0 ? next : waiting.slice(0, 1);
		now.forEach((i, k) => {
			const beside = near[i]!.filter((j) => placed[j] === 1);
			const [px, py] = beside.length
				? [beside, beside].map(
						(all, axis) => all.reduce((sum, j) => sum + (axis ? y : x)[j]!, 0) / all.length,
					)
				: [midX, midY];
			const outward = Math.atan2(py! - midY, px! - midX);
			const turn = now.length === 1 ? outward : k * TURN;
			const out = 50 + Math.sqrt(k) * 16;
			// A fan around its node, leaning away from the middle.
			sims.set(i, {
				idx: i,
				x: px! + Math.cos(turn) * out + Math.cos(outward) * 40,
				y: py! + Math.sin(turn) * out + Math.sin(outward) * 40,
			});
			const grownFrom = beside[0];
			from.x[i] = grownFrom === undefined ? px! : from.x[grownFrom]!;
			from.y[i] = grownFrom === undefined ? py! : from.y[grownFrom]!;
		});
		for (const i of now) {
			const node = sims.get(i)!;
			[x[i], y[i]] = [node.x!, node.y!];
			placed[i] = 1;
		}
		const taken = new Set(now);
		waiting = waiting.filter((i) => !taken.has(i));
	}
	if (fresh.length > 0) {
		const all: SimNode[] = nodes.id.map(
			(_, i) => sims.get(i) ?? { idx: i, x: x[i]!, y: y[i]!, fx: x[i]!, fy: y[i]! },
		);
		const links = Array.from({ length: pairs.length / 2 }, (_, e) => ({
			source: all[pairs[e * 2]!]!,
			target: all[pairs[e * 2 + 1]!]!,
		})).filter(({ source, target }) => sims.has(source.idx) || sims.has(target.idx));
		// Cooled in about sixty ticks, not the whole graph's hundred and seventy: the rest is settled already.
		const sim = forces(all, links, degree).alpha(0.6).alphaDecay(0.06);
		for (let tick = 0; sim.alpha() > 0.02 && tick < 200; tick++) sim.tick();
		for (const [i, node] of sims) [x[i], y[i]] = [node.x!, node.y!];
	}
	return {
		idToIdx,
		x,
		y,
		size: Float32Array.from(degree, sizeOf),
		degree,
		edges: Uint32Array.from(pairs),
		edgeRow: Uint32Array.from(rows),
		from,
	};
}

/** What draws a graph's nodes together and keeps them apart, before the pull that shapes the whole. */
function forces(
	nodes: SimNode[],
	links: { source: SimNode; target: SimNode }[],
	degree: Uint32Array,
) {
	const sizeAt = (node: SimNode): number => sizeOf(degree[node.idx]!);
	return forceSimulation<SimNode>(nodes)
		.stop()
		.force(
			'charge',
			forceManyBody<SimNode>().strength((node) => -260 - 12 * sizeAt(node)),
		)
		.force(
			'link',
			forceLink<SimNode, { source: SimNode; target: SimNode }>(links).distance(
				(link) => 76 + (sizeAt(link.source) + sizeAt(link.target)) / 2,
			),
		)
		.force(
			'collide',
			forceCollide<SimNode>((node) => sizeAt(node) / 2 + 12),
		);
}

/** Place the connected nodes by a settled simulation, drawn together more across the canvas's short side and then
 *  spread along its long one until they have its shape. */
function settle(
	degree: Uint32Array,
	pairs: readonly number[],
	x: Float32Array,
	y: Float32Array,
	aspect: number,
): void {
	const joined: SimNode[] = [];
	const at = new Map<number, SimNode>();
	const count = degree.reduce((sum, d) => sum + (d > 0 ? 1 : 0), 0);
	const radius = 40 + count * 2;
	degree.forEach((d, idx) => {
		if (d === 0) return;
		const turn = (joined.length / count) * Math.PI * 2;
		const node = { idx, x: Math.cos(turn) * radius, y: Math.sin(turn) * radius };
		joined.push(node);
		at.set(idx, node);
	});
	if (joined.length === 0) return;
	const links: { source: SimNode; target: SimNode }[] = [];
	for (let e = 0; e < pairs.length; e += 2)
		links.push({ source: at.get(pairs[e]!)!, target: at.get(pairs[e + 1]!)! });
	const sim = forces(joined, links, degree)
		.force('x', forceX<SimNode>(0).strength(0.05 / aspect))
		.force('y', forceY<SimNode>(0).strength(0.05 * aspect));
	for (let tick = 0; sim.alpha() > 0.02 && tick < 400; tick++) sim.tick();
	const span = (axis: 'x' | 'y'): number => {
		const at = joined.map((node) => node[axis] ?? 0);
		return Math.max(1, Math.max(...at) - Math.min(...at));
	};
	// Only ever apart, never closer: what the simulation kept clear stays clear.
	const off = aspect / (span('x') / span('y'));
	const most = joined.length > 2 ? 2.5 : 1;
	const [acrossBy, downBy] = [
		Math.min(most, Math.max(1, off)),
		Math.min(most, Math.max(1, 1 / off)),
	];
	for (const node of joined) {
		x[node.idx] = (node.x ?? 0) * acrossBy;
		y[node.idx] = (node.y ?? 0) * downBy;
	}
}

/** Place the nodes that relate to nothing in rows under the connected ones, no wider than they are. */
function pack(
	type: readonly string[],
	degree: Uint32Array,
	x: Float32Array,
	y: Float32Array,
): void {
	const alone: number[] = [];
	let left = Infinity;
	let right = -Infinity;
	let bottom = -Infinity;
	degree.forEach((d, i) => {
		if (d === 0) {
			alone.push(i);
			return;
		}
		left = Math.min(left, x[i]!);
		right = Math.max(right, x[i]!);
		bottom = Math.max(bottom, y[i]!);
	});
	if (alone.length === 0) return;
	const anyJoined = bottom > -Infinity;
	// As wide as the picture above, but never one long line under a wide one; alone, a block twice as wide as tall.
	const wanted = Math.ceil(Math.sqrt(alone.length * (anyJoined ? 8 : 2)));
	const fits = anyJoined ? Math.max(1, Math.floor((right - left) / PACK) + 1) : wanted;
	const across = Math.min(wanted, fits, alone.length);
	const middle = anyJoined ? (left + right) / 2 : 0;
	const top = anyJoined ? bottom + PACK_CLEAR : 0;
	alone.sort((a, b) => (type[a] ?? '').localeCompare(type[b] ?? '') || a - b);
	alone.forEach((node, i) => {
		x[node] = middle + ((i % across) - (across - 1) / 2) * PACK;
		y[node] = top + Math.floor(i / across) * PACK;
	});
}

/** The extent of laid-out positions with room for a node and its name at every edge, which the renderer's camera fits. */
export function fitOf(
	xs: Float32Array,
	ys: Float32Array,
): { minX: number; minY: number; maxX: number; maxY: number } {
	const n = xs.length;
	if (n === 0) return { minX: -1, minY: -1, maxX: 1, maxY: 1 };
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (let i = 0; i < n; i++) {
		minX = Math.min(minX, xs[i]!);
		minY = Math.min(minY, ys[i]!);
		maxX = Math.max(maxX, xs[i]!);
		maxY = Math.max(maxY, ys[i]!);
	}
	return { minX: minX - 60, minY: minY - 30, maxX: maxX + 60, maxY: maxY + 44 };
}
