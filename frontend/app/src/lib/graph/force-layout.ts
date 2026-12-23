/**
 * A graph's node positions for the WebGPU renderer (`./gpu-graph.svelte`): a d3-force layout settled before
 * it is drawn, so the nodes mount in their final places and the camera fits once, not three times while a
 * live simulation moves. Shared by the stamped knowledge graph (`./graph-explorer.svelte.ts`) and a plain
 * table's set-up graph (`#lib/dock/panels/PlainGraphPanel.svelte`).
 *
 * The connected nodes are the picture: they alone are simulated, and laid out in the shape of the canvas they are for.
 * What belongs together stands together, apart from the rest (`./graph-groups.ts`), so a graph whose every node is a few
 * links from every other is read by its groups and not as one knot. A node that relates to nothing has no place a force
 * could give it (it would only be pushed out into a ring around the rest), so those are packed under the picture in a
 * block of small marks, in order of their type.
 */
import {
	forceCollide,
	forceLink,
	forceManyBody,
	forceSimulation,
	forceX,
	forceY,
	type ForceLink,
	type Simulation,
	type SimulationNodeDatum,
} from 'd3-force';
import { groupsOf, spreadOut, tangleOf } from './graph-groups.ts';

type SimNode = SimulationNodeDatum & { idx: number };
type SimLink = { source: SimNode; target: SimNode };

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
	/** How many nodes each is joined to. */
	degree: Uint32Array<ArrayBuffer>;
	/** Index pairs of the edges whose two ends are both laid out and are two nodes. */
	edges: Uint32Array<ArrayBuffer>;
	/** Each drawn edge's row in the answer: its type and its weight are read from there. */
	edgeRow: Uint32Array<ArrayBuffer>;
	/** A graph changed in place (`layoutAround`): where each node starts from, the new ones at the node they grow out of
	 *  and the rest where they are. */
	from?: { x: Float32Array<ArrayBuffer>; y: Float32Array<ArrayBuffer> };
	/** The nodes a change in place gave a place. */
	fresh?: readonly number[];
	/** The nodes a change in place is there to show: the camera stays where the reader left it while it shows them. */
	sight?: readonly number[];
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

/** The room at the foot of a graph's canvas that the graph is laid out and fitted above, CSS px: the zoom controls stand
 *  there, and its legend, on two lines at most. */
export const FOOT = 64;
/** How many times as wide as high a canvas is above its foot, the shape its graph is laid out in; undefined for one not
 *  measured yet. */
export const shapeOf = (width: number, height: number): number | undefined =>
	height > 0 ? width / Math.max(1, height - FOOT) : undefined;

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
	const { drawn, pairs } = linksOf(nodes, edges);
	const n = nodes.length;
	const x = new Float32Array(n);
	const y = new Float32Array(n);
	settle(drawn.degree, pairs, x, y, Math.min(3, Math.max(1 / 3, aspect)));
	pack(nodes.type, drawn.degree, x, y);
	return { ...drawn, x, y };
}

/** What is drawn of `edges`, those whose two ends are both among `nodes` and are two nodes; and which nodes they join, as
 *  pairs of their places there, each two of them once however many edges run between them. */
function linksOf(nodes: NodeColumns, edges: EdgeColumns) {
	const idToIdx = new Map(nodes.id.map((id, i) => [id, i]));
	const ends: number[] = [];
	const rows: number[] = [];
	const pairs: number[] = [];
	const joined = new Set<number>();
	const degree = new Uint32Array(nodes.length);
	for (let e = 0; e < edges.length; e++) {
		const a = idToIdx.get(edges.source[e]!);
		const b = idToIdx.get(edges.target[e]!);
		if (a === undefined || b === undefined || a === b) continue;
		ends.push(a, b);
		rows.push(e);
		const two = Math.min(a, b) * nodes.length + Math.max(a, b);
		if (joined.has(two)) continue;
		joined.add(two);
		pairs.push(a, b);
		degree[a]! += 1;
		degree[b]! += 1;
	}
	const drawn = {
		idToIdx,
		size: Float32Array.from(degree, sizeOf),
		degree,
		edges: Uint32Array.from(ends),
		edgeRow: Uint32Array.from(rows),
	};
	return { drawn, pairs };
}

/** `laid` with only `nodes` of it drawn, each where it stands there, and the `edges` between them. */
export function layoutWithin(
	nodes: NodeColumns,
	edges: EdgeColumns,
	{ idToIdx, x, y, from }: LaidOut,
): LaidOut {
	const at = nodes.id.map((id) => idToIdx.get(id)!);
	const of = (all: Float32Array) => Float32Array.from(at, (i) => all[i]!);
	return {
		...linksOf(nodes, edges).drawn,
		x: of(x),
		y: of(y),
		...(from && { from: { x: of(from.x), y: of(from.y) } }),
	};
}

/** The angle between one new node of a parent and the next, which fills a fan evenly however many there are. */
const TURN = Math.PI * (3 - Math.sqrt(5));

/**
 * Lay `nodes` out around those `held` has places for, which stay exactly there: a graph grown in place, whose reader
 * knows where everything is. A new node starts at the nodes it relates to, on the side of them away from the middle of
 * the graph, and settles where the rest leaves it room. One that stood `packed` (`pack`) while it related to nothing stays
 * there until it relates to another, and is then given a place as a new one is: its row has no room for a node of a graph.
 */
export function layoutAround(
	nodes: NodeColumns,
	edges: EdgeColumns,
	held: ReadonlyMap<string, readonly [number, number]>,
	packed: ReadonlyMap<string, readonly [number, number]> = new Map(),
): LaidOut {
	const { drawn, pairs } = linksOf(nodes, edges);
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
		const at = held.get(id) ?? (drawn.degree[i] === 0 ? packed.get(id) : undefined);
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
			[from.x[i], from.y[i]] =
				packed.get(nodes.id[i]!) ??
				(grownFrom === undefined ? [px!, py!] : [from.x[grownFrom]!, from.y[grownFrom]!]);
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
		const sim = forces(all, links, drawn.degree).alpha(0.6).alphaDecay(0.06);
		for (let tick = 0; sim.alpha() > 0.02 && tick < 200; tick++) sim.tick();
		for (const [i, node] of sims) [x[i], y[i]] = [node.x!, node.y!];
	}
	return { ...drawn, x, y, from, fresh };
}

/** What draws a graph's nodes together and keeps them apart, before the pull that shapes the whole. */
function forces(nodes: SimNode[], links: SimLink[], degree: Uint32Array) {
	const sizeAt = (node: SimNode): number => sizeOf(degree[node.idx]!);
	return forceSimulation<SimNode>(nodes)
		.stop()
		.force(
			'charge',
			forceManyBody<SimNode>().strength((node) => -260 - 12 * sizeAt(node)),
		)
		.force(
			'link',
			forceLink<SimNode, SimLink>(links).distance(
				(link) => 76 + (sizeAt(link.source) + sizeAt(link.target)) / 2,
			),
		)
		.force(
			'collide',
			forceCollide<SimNode>((node) => sizeAt(node) / 2 + 12),
		);
}

/** The tangle (`tangleOf`) from which a graph's groups stand wholly apart. */
const TANGLED = 0.6;
/** The room each node adds to the size of its group, past its own mark. */
const GROUP_ROOM = 34;
/** How strongly two groups are drawn together, by however many links, and each node to the middle of its own group. */
const BETWEEN = 0.15;
const TOGETHER = 0.25;

/**
 * Draw each group of nodes that belong together about a middle of its own, and the groups apart: a link from one to
 * another is longer by the size of both, and all of them pull as one. The more tangled the graph the more so, since one
 * without a loop shows its shape as it is.
 */
function standApart(
	sim: Simulation<SimNode, undefined>,
	pairs: readonly number[],
	degree: Uint32Array,
): void {
	const n = degree.length;
	const by = Math.min(1, tangleOf(n, pairs) / TANGLED);
	const group = groupsOf(n, pairs);
	const area = new Map<number, number>();
	for (const { idx } of sim.nodes())
		area.set(group[idx]!, (area.get(group[idx]!) ?? 0) + (sizeOf(degree[idx]!) + GROUP_ROOM) ** 2);
	const radius = (node: SimNode): number => Math.sqrt(area.get(group[node.idx]!)! / Math.PI);
	const crosses = ({ source, target }: SimLink): boolean => group[source.idx] !== group[target.idx];
	const between = ({ source, target }: SimLink): number => {
		const [a, b] = [group[source.idx]!, group[target.idx]!];
		return Math.min(a, b) * n + Math.max(a, b);
	};
	const link = sim.force<ForceLink<SimNode, SimLink>>('link')!;
	const joins = new Map<number, number>();
	for (const each of link.links()) joins.set(between(each), (joins.get(between(each)) ?? 0) + 1);
	const [length, pull] = [link.distance(), link.strength()];
	link
		.distance(
			(each, i, all) =>
				length(each, i, all) +
				(crosses(each) ? by * (radius(each.source) + radius(each.target)) : 0),
		)
		.strength((each, i, all) => {
			const own = pull(each, i, all);
			return crosses(each)
				? own + by * Math.min(0, BETWEEN / joins.get(between(each))! - own)
				: own;
		});
	sim.force('group', (alpha: number) => {
		const middle = new Map<number, { x: number; y: number; count: number }>();
		for (const { idx, x, y } of sim.nodes()) {
			const sum = middle.get(group[idx]!) ?? { x: 0, y: 0, count: 0 };
			middle.set(group[idx]!, { x: sum.x + x!, y: sum.y + y!, count: sum.count + 1 });
		}
		for (const node of sim.nodes()) {
			const { x, y, count } = middle.get(group[node.idx]!)!;
			node.vx! += (x / count - node.x!) * TOGETHER * by * alpha;
			node.vy! += (y / count - node.y!) * TOGETHER * by * alpha;
		}
	});
}

/** The distance a link stands for where the nodes start, about what the forces leave between two nodes joined. */
const STEP = 90;

/** Place the connected nodes: each as far from the others as the links between them, then settled by the forces, drawn
 *  together more across the canvas's short side, and spread along its long one until they have its shape. */
function settle(
	degree: Uint32Array,
	pairs: readonly number[],
	x: Float32Array,
	y: Float32Array,
	aspect: number,
): void {
	const start = spreadOut(degree.length, pairs, STEP);
	const joined: SimNode[] = [];
	const at = new Map<number, SimNode>();
	degree.forEach((d, idx) => {
		if (d === 0) return;
		const node = { idx, x: start.x[idx]!, y: start.y[idx]! };
		joined.push(node);
		at.set(idx, node);
	});
	if (joined.length === 0) return;
	const links: SimLink[] = [];
	for (let e = 0; e < pairs.length; e += 2)
		links.push({ source: at.get(pairs[e]!)!, target: at.get(pairs[e + 1]!)! });
	const sim = forces(joined, links, degree)
		.force('x', forceX<SimNode>(0).strength(0.05 / aspect))
		.force('y', forceY<SimNode>(0).strength(0.05 * aspect));
	standApart(sim, pairs, degree);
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
