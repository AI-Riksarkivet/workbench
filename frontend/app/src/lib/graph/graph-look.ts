/**
 * How each node and edge of a graph is drawn now, the pure part of the renderer (`./gpu-graph.svelte`): a hovered node
 * lights its neighbours and dims the rest, the selection is marked and its edges lit, and a type isolated in the legend
 * dims the others. The bytes are what the shaders read (`graph-nodes.*.wgsl`, `graph-edges.*.wgsl`).
 */
import { between } from './graph-parts.ts';

/** A node's look: the low bits its state, the rest the ring it carries. */
export const NODE = { normal: 0, dimmed: 2, hovered: 4, selected: 8 } as const;
/** An edge's look. */
export const EDGE = { normal: 0, lit: 1, dimmed: 2 } as const;

/** The most lit edges each drawn in the whole of its colour, and the least of it one keeps among more. */
const LIT_WHOLE = 24;
const LIT_LEAST = 0.4;

/** How much of the accent each of `lit` edges keeps: a well connected node's run into one another, and would cover what
 *  they lead to. */
export const litShare = (lit: number): number =>
	Math.max(LIT_LEAST, Math.min(1, Math.sqrt(LIT_WHOLE / Math.max(lit, 1))));

/** Each node's neighbours and edges, as one pass over the edges packs them. */
export class Adjacency {
	readonly length: number;
	/** The edges' ends, as index pairs. */
	readonly edges: Uint32Array;
	readonly #from: Uint32Array;
	readonly #edgesOf: Uint32Array;

	constructor(length: number, edges: Uint32Array) {
		this.length = length;
		this.edges = edges;
		const from = new Uint32Array(length + 1);
		for (const end of edges) from[end + 1]! += 1;
		for (let i = 0; i < length; i++) from[i + 1]! += from[i]!;
		const next = from.slice();
		const edgesOf = new Uint32Array(edges.length);
		edges.forEach((end, at) => (edgesOf[next[end]!++] = at >> 1));
		this.#from = from;
		this.#edgesOf = edgesOf;
	}

	/** The edges that end at `node`. */
	edgesOf(node: number): Uint32Array {
		return this.#edgesOf.subarray(this.#from[node], this.#from[node + 1]);
	}

	/** The nodes `node` relates to, each once, in the edges' order. */
	neighbours(node: number): number[] {
		const found = new Set<number>();
		for (const e of this.edgesOf(node)) {
			const a = this.edges[e * 2]!;
			found.add(a === node ? this.edges[e * 2 + 1]! : a);
		}
		return [...found];
	}
}

export interface Focus {
	/** Whether each node is shown whole (1) or dimmed by the legend (0); null shows every one. */
	shown: Uint8Array | null;
	hover: number | null;
	selected: number | null;
	/** A path followed, its nodes in order: it is lit and the rest dimmed, but while a node is hovered. */
	along?: readonly number[] | null;
	/** The node the keyboard is on: as the pointer's, but on a path followed, which it moves over and leaves lit. */
	cursor?: number | null;
	/** The edge the pointer rests on: lit with every other between its two ends, those named, and nothing else changed. */
	edge?: number | null;
}

export interface Look {
	nodes: Uint8Array;
	edges: Uint8Array;
	/** The nodes always named, the first the most: the hovered one, the selected one and the two an edge pointed at joins,
	 *  or a path's in order. */
	named: number[];
	/** The other nodes the hovered and the selected one relate to, named next. */
	beside: number[];
}

/** How the graph is drawn with `focus`. */
export function lookOf(
	adjacency: Adjacency,
	{ shown, hover: pointed, selected, along = null, cursor = null, edge = null }: Focus,
): Look {
	const nodes = new Uint8Array(adjacency.length);
	const edges = new Uint8Array(adjacency.edges.length / 2);
	if (along !== null && pointed === null) return pathLook(nodes, edges, adjacency, along, cursor);
	const hover = pointed ?? cursor;
	const near = new Set(hover === null ? [] : [hover, ...adjacency.neighbours(hover)]);
	for (let i = 0; i < nodes.length; i++) {
		if (hover === null ? shown !== null && shown[i] !== 1 : !near.has(i)) nodes[i] = NODE.dimmed;
	}
	const lit = hover ?? selected;
	/** Whether the edge from the lit node to `other` is lit with it: not to a neighbour the legend dims. */
	const reaches = (other: number): boolean => nodes[other] !== NODE.dimmed;
	for (let e = 0; e < edges.length; e++) {
		const a = adjacency.edges[e * 2]!;
		const b = adjacency.edges[e * 2 + 1]!;
		if (lit !== null && ((a === lit && reaches(b)) || (b === lit && reaches(a))))
			edges[e] = EDGE.lit;
		else if (hover !== null || nodes[a] === NODE.dimmed || nodes[b] === NODE.dimmed)
			edges[e] = EDGE.dimmed;
	}
	const heads = [hover, selected].filter((i) => i !== null);
	const beside = heads.flatMap((i) => adjacency.neighbours(i)).filter(reaches);
	const read = edge !== null && edges[edge] !== EDGE.dimmed;
	if (read) for (const e of between(adjacency.edges, edge).flat()) edges[e] = EDGE.lit;
	const ends = read ? adjacency.edges.subarray(edge * 2, edge * 2 + 2) : [];
	if (selected !== null) nodes[selected] = NODE.selected;
	if (hover !== null) nodes[hover]! = NODE.hovered | (hover === selected ? NODE.selected : 0);
	const named = new Set([...heads, ...ends]);
	return {
		nodes,
		edges,
		named: [...named],
		beside: [...new Set(beside)].filter((i) => !named.has(i)),
	};
}

/** How a path is followed: its nodes whole and named in order, the edges from each to the next lit, the rest dimmed. */
function pathLook(
	nodes: Uint8Array,
	edges: Uint8Array,
	adjacency: Adjacency,
	along: readonly number[],
	cursor: number | null,
): Look {
	nodes.fill(NODE.dimmed);
	edges.fill(EDGE.dimmed);
	along.forEach((node, i) => {
		nodes[node] = i === 0 || i === along.length - 1 ? NODE.selected : NODE.normal;
		for (const e of adjacency.edgesOf(node)) {
			const [a, b] = [adjacency.edges[e * 2]!, adjacency.edges[e * 2 + 1]!];
			if ((a === node ? b : a) === along[i + 1]) edges[e] = EDGE.lit;
		}
	});
	if (cursor === null) return { nodes, edges, named: [...along], beside: [] };
	nodes[cursor] = NODE.hovered | (nodes[cursor] === NODE.selected ? NODE.selected : 0);
	return { nodes, edges, named: [...new Set([...along, cursor])], beside: [] };
}

/** An edge's width, CSS px, from the lightest to the heaviest of the graph's. */
const THIN = 1.2;
const THICK = 4;

/** The width of each of `count` edges by its weight among the graph's: all alike where the weights are. */
export function edgeWidths(count: number, weights: ArrayLike<number>): Float32Array {
	const of = Float32Array.from({ length: count }, (_, e) => weights[e] ?? 0);
	const least = of.reduce((a, b) => Math.min(a, b), Infinity);
	const span = of.reduce((a, b) => Math.max(a, b), -Infinity) - least;
	return of.map((w) => (span > 0 ? THIN + (THICK - THIN) * Math.sqrt((w - least) / span) : THIN));
}

/** How long an edge between two nodes side by side is at most, data units: about twice what the layout gives a link. */
const BESIDE = 170;
/** The least of itself a long edge keeps, where one or two cross the picture and where they would cover it. */
const FEW_KEEP = 0.64;
const MANY_KEEP = 0.2;
/** How many times over they would span the picture, end to end, before they give way further. */
const SPANS = 10;

/**
 * How much of a resting edge's opacity each of `edges` keeps, its nodes at `x` and `y`: all of it between two nodes side
 * by side, and less the longer it is, so the eye meets what stands together before the lines from there to the rest. The more
 * of the picture the long ones would cover the less each keeps, which leaves the few of an open graph easy to follow.
 */
export function edgeShares(
	edges: Uint32Array,
	x: Float32Array,
	y: Float32Array,
): Float32Array<ArrayBuffer> {
	const length = Float32Array.from({ length: edges.length / 2 }, (_, e) => {
		const [a, b] = [edges[e * 2]!, edges[e * 2 + 1]!];
		return Math.hypot(x[a]! - x[b]!, y[a]! - y[b]!);
	});
	const span = (at: Float32Array): number =>
		at.reduce((most, v) => Math.max(most, v), -Infinity) -
		at.reduce((least, v) => Math.min(least, v), Infinity);
	const long = length.reduce((sum, by) => sum + (by > BESIDE ? by : 0), 0);
	const spans = long / Math.sqrt(Math.max(1, span(x) * span(y)));
	const least = Math.max(MANY_KEEP, Math.min(FEW_KEEP, (FEW_KEEP * SPANS) / Math.max(1, spans)));
	return length.map((by) => (by <= BESIDE ? 1 : Math.max(least, (BESIDE / by) ** 1.5)));
}

/** The least of its opacity a resting edge keeps to be named: words along a line the eye passes over are only noise. */
const NAMED_FROM = 0.5;

/** The edges plain enough to be named at rest, the plainest first, of the opacity each keeps (`edgeShares`). */
export const namedAtRest = (shares: Float32Array): number[] =>
	Array.from(shares, (_, e) => e)
		.filter((e) => shares[e]! >= NAMED_FROM)
		.sort((a, b) => shares[b]! - shares[a]! || a - b);
