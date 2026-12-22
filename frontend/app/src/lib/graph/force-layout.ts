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
	const n = nodes.length;
	const idToIdx = new Map(nodes.id.map((id, i) => [id, i]));
	const pairs: number[] = [];
	const rows: number[] = [];
	const degree = new Uint32Array(n);
	for (let e = 0; e < edges.length; e++) {
		const a = idToIdx.get(edges.source[e]!);
		const b = idToIdx.get(edges.target[e]!);
		if (a === undefined || b === undefined || a === b) continue;
		pairs.push(a, b);
		rows.push(e);
		degree[a]! += 1;
		degree[b]! += 1;
	}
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
	const sizeAt = (node: SimNode): number => sizeOf(degree[node.idx]!);
	const sim = forceSimulation<SimNode>(joined)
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
		)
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
