/**
 * How each node and edge of a graph is drawn now, the pure part of the renderer (`./gpu-graph.svelte`): a hovered node
 * lights its neighbours and dims the rest, the selection is marked and its edges lit, and a type isolated in the legend
 * dims the others. The bytes are what the shaders read (`graph-nodes.*.wgsl`, `graph-edges.*.wgsl`).
 */

/** A node's look: the low bits its state, the rest the ring it carries. */
export const NODE = { normal: 0, dimmed: 2, hovered: 4, selected: 8 } as const;
/** An edge's look. */
export const EDGE = { normal: 0, lit: 1, dimmed: 2 } as const;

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
}

export interface Look {
	nodes: Uint8Array;
	edges: Uint8Array;
	/** The nodes always named, the first the most: the hovered one, the selected one, then their neighbours. */
	named: number[];
}

/** How the graph is drawn with `focus`. */
export function lookOf(
	adjacency: Adjacency,
	{ shown, hover: pointed, selected, along = null, cursor = null }: Focus,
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
	if (selected !== null) nodes[selected] = NODE.selected;
	if (hover !== null) nodes[hover]! = NODE.hovered | (hover === selected ? NODE.selected : 0);
	return { nodes, edges, named: [...new Set([...heads, ...beside])] };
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
	if (cursor === null) return { nodes, edges, named: [...along] };
	nodes[cursor] = NODE.hovered | (nodes[cursor] === NODE.selected ? NODE.selected : 0);
	return { nodes, edges, named: [...new Set([...along, cursor])] };
}

/** The longest description that is drawn as a relationship's name: past it, it is a sentence about the two. */
const NAME_CHARS = 24;

/** What a relationship is called on the canvas: its type as words, else its description where that is a name's length,
 *  else nothing. */
export function relationName(type: string, description: string): string {
	if (type !== '') return type.replaceAll('_', ' ').toLocaleLowerCase();
	return description.length <= NAME_CHARS ? description : '';
}
