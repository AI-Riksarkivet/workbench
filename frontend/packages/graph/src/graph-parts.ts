/**
 * What a graph shows after its reader's steps on it, the pure part of `./graph-state.svelte.ts`: the graph answered
 * first, what each expansion added, the paths found, and the node it is narrowed to. Nothing is taken out of an answer;
 * what is not shown is only left out of what is drawn.
 */
import { told, type Told } from './graph-words.ts';

/** A graph's nodes as columns, an entry a node in each. */
export interface GraphNodes {
	length: number;
	/** What names each among all of the graph's. */
	id: readonly string[];
	name: readonly string[];
	/** What kind of thing each is, empty for none. */
	type: readonly string[];
	/** How much each stands for, by the app's own count: kept with the node, and not drawn. */
	weight?: ArrayLike<number>;
}

/** A graph's relationships as columns, an entry a relationship in each. */
export interface GraphEdges {
	length: number;
	/** The ids of the node each runs from, and of the one it runs to. */
	source: readonly string[];
	target: readonly string[];
	/** The kind of relationship each is (`WORKS_AT`), empty for none, and what it says; several of either are lines. */
	type?: readonly string[];
	description?: readonly string[];
	/** How many relationships each stands for; 1 where none is given. */
	weight?: ArrayLike<number>;
}

/** A graph, or a part of one. */
export interface GraphPart {
	nodes: GraphNodes;
	edges: GraphEdges;
}

/** What one read adds to a graph drawn, and how many further neighbours the node has, not answered. */
export interface Grown {
	part: GraphPart;
	more: number;
}

/** The shortest paths between two nodes, as they were found. */
export interface FoundPaths {
	/** The nodes on the paths, and every edge among those. */
	part: GraphPart;
	/** Each path's nodes, in order, the most related first. */
	routes: readonly (readonly string[])[];
	/** How many there are in all, and how many steps each takes: null where none joins the two within `mostSteps`. */
	total: number;
	steps: number | null;
	mostSteps: number;
	/** Why the search stopped short of an answer. */
	cut: string | null;
}

/** What relationship `e` weighs, its kind and what it says. */
export const weightOf = (edges: GraphEdges, e: number): number => edges.weight?.[e] ?? 1;
export const typeOf = (edges: GraphEdges, e: number): string => edges.type?.[e] ?? '';
export const descriptionOf = (edges: GraphEdges, e: number): string => edges.description?.[e] ?? '';

/** What expanding a node added. */
export interface Expansion extends Grown {
	of: string;
}

/** Where a node stands, in the layout's units. */
export type Place = readonly [x: number, y: number];

/** The paths found between two nodes, and what the two are called: none of them may be drawn where no path was found. */
export interface NamedPaths extends FoundPaths {
	what: string;
}

/** What the reader made of a graph: one state of the view, which going back a step goes back to whole. */
export interface GraphStand {
	base: GraphPart;
	expansions: readonly Expansion[];
	/** The node shown with its neighbours alone. */
	only: string | null;
	paths: NamedPaths | null;
	/** Where the nodes the reader moved stand, by their ids; every other is where the layout put it. */
	moved: ReadonlyMap<string, Place>;
	/** What the step to it did, in words. */
	did: string;
}

/** The state a graph is opened in, or one read in another's place, which `did` says. */
export const untouched = (base: GraphPart, did = ''): GraphStand => ({
	base,
	expansions: [],
	only: null,
	paths: null,
	moved: new Map(),
	did,
});

/** An edge's identity among several answers: its two ends and what it is called, which every answer has alike. */
const edgeKey = (edges: GraphEdges, e: number): string =>
	`${edges.source[e]}\u0000${edges.target[e]}\u0000${typeOf(edges, e)}\u0000${descriptionOf(edges, e)}`;

/** `parts` as one graph: a node and an edge that several of them hold once, in the order first met. */
function joined(parts: readonly GraphPart[], keep: ReadonlySet<string> | null): GraphPart {
	const nodes = new Map<string, readonly [GraphNodes, number]>();
	const edges = new Map<string, readonly [GraphEdges, number]>();
	for (const { nodes: held, edges: links } of parts) {
		held.id.forEach((id, i) => {
			if (!nodes.has(id) && (keep === null || keep.has(id))) nodes.set(id, [held, i]);
		});
		for (let e = 0; e < links.length; e++) {
			const key = edgeKey(links, e);
			if (!edges.has(key)) edges.set(key, [links, e]);
		}
	}
	const at = [...nodes.values()];
	const between = [...edges.values()].filter(
		([links, e]) => nodes.has(links.source[e]!) && nodes.has(links.target[e]!),
	);
	return {
		nodes: {
			length: at.length,
			id: at.map(([n, i]) => n.id[i]!),
			name: at.map(([n, i]) => n.name[i]!),
			type: at.map(([n, i]) => n.type[i]!),
			weight: Float64Array.from(at, ([n, i]) => n.weight?.[i] ?? 0),
		},
		edges: {
			length: between.length,
			source: between.map(([l, e]) => l.source[e]!),
			target: between.map(([l, e]) => l.target[e]!),
			description: between.map(([l, e]) => descriptionOf(l, e)),
			type: between.map(([l, e]) => typeOf(l, e)),
			weight: Float64Array.from(between, ([l, e]) => weightOf(l, e)),
		},
	};
}

/** `id` and the nodes `part` joins it to. */
export function neighbourhood({ edges }: GraphPart, id: string): Set<string> {
	const near = new Set([id]);
	for (let e = 0; e < edges.length; e++) {
		if (edges.source[e] === id) near.add(edges.target[e]!);
		if (edges.target[e] === id) near.add(edges.source[e]!);
	}
	return near;
}

/** What is drawn of `state`. */
export function visible({
	base,
	expansions,
	only,
	paths,
}: Pick<GraphStand, 'base' | 'expansions' | 'only'> & { paths: FoundPaths | null }): GraphPart {
	if (expansions.length === 0 && only === null && paths === null) return base;
	const all = joined(
		[base, ...expansions.map((e) => e.part), ...(paths ? [paths.part] : [])],
		null,
	);
	if (only === null) return all;
	// A path found from a focus is drawn whole: its nodes are what was asked for.
	return joined([all], new Set([...neighbourhood(all, only), ...(paths?.part.nodes.id ?? [])]));
}

/** `expansions` without the one of `id`, nor those of a node only it (or one of them) had added. */
export function withoutExpansion(
	base: GraphPart,
	expansions: readonly Expansion[],
	id: string,
): Expansion[] {
	let left = expansions.filter((e) => e.of !== id);
	for (;;) {
		const held = new Set([...base.nodes.id, ...left.flatMap((e) => e.part.nodes.id)]);
		const next = left.filter((e) => held.has(e.of));
		if (next.length === left.length) return left;
		left = next;
	}
}

/** The nodes of `part` that relate to `id` and to no other, which go where it goes; none of one that itself relates to one
 *  alone, so two joined to each other can be parted. */
export function hanging({ edges }: GraphPart, id: string): string[] {
	const near = new Map<string, Set<string>>();
	const join = (one: string, other: string): void => {
		near.set(one, (near.get(one) ?? new Set()).add(other));
	};
	for (let e = 0; e < edges.length; e++) {
		const [a, b] = [edges.source[e]!, edges.target[e]!];
		if (a === b) continue;
		join(a, b);
		join(b, a);
	}
	const beside = [...(near.get(id) ?? [])];
	return beside.length < 2 ? [] : beside.filter((other) => near.get(other)!.size === 1);
}

/** Every edge between the two nodes that `edge` of `edges` (index pairs) joins: those that run as it does, then those that
 *  run back. */
export function between(edges: Uint32Array, edge: number): [there: number[], back: number[]] {
	const [from, to] = [edges[edge * 2], edges[edge * 2 + 1]];
	const [there, back]: [number[], number[]] = [[], []];
	for (let e = 0; e < edges.length / 2; e++) {
		const [a, b] = [edges[e * 2], edges[e * 2 + 1]];
		if (a === from && b === to) there.push(e);
		else if (a === to && b === from) back.push(e);
	}
	return [there, back];
}

/** A node another relates to, and what the relationships that run the one way between them are called and say. */
export interface Neighbour extends Told {
	id: string;
	name: string;
	/** The node's type. */
	type: string;
	/** Whether they run to it, not from it. */
	out: boolean;
}

/** What `id` relates to in `part`: each node once a way, in the order first met, at most `most` of them, and how many
 *  there are past those. */
export function neighboursOf(
	{ nodes, edges }: GraphPart,
	id: string,
	most = Infinity,
): { neighbours: Neighbour[]; more: number } {
	const place = new Map(nodes.id.map((node, i) => [node, i]));
	const met = new Map<string, { id: string; out: boolean; edges: number[] }>();
	for (let e = 0; e < edges.length; e++) {
		const out = edges.source[e] === id;
		if (!out && edges.target[e] !== id) continue;
		const other = (out ? edges.target[e] : edges.source[e])!;
		const key = `${out ? '>' : '<'}${other}`;
		const held = met.get(key) ?? { id: other, out, edges: [] };
		held.edges.push(e);
		met.set(key, held);
	}
	const lines = (of: typeof typeOf, rows: readonly number[]): string =>
		rows.map((e) => of(edges, e)).join('\n');
	const neighbours = [...met.values()].slice(0, most).map(({ id: other, out, edges: rows }) => {
		const i = place.get(other) ?? -1;
		return {
			id: other,
			name: nodes.name[i] ?? other,
			type: nodes.type[i] ?? '',
			out,
			...told(lines(typeOf, rows), lines(descriptionOf, rows)),
		};
	});
	return { neighbours, more: met.size - neighbours.length };
}

/** One step of a path: what joins a node to the next, and whether it runs that way (or back). */
export interface PathStep extends Told {
	from: string;
	to: string;
	forward: boolean;
}

/** The steps of `route` through `part`, each by the heaviest edge between its two nodes. */
export function pathSteps({ nodes, edges }: GraphPart, route: readonly string[]): PathStep[] {
	const name = new Map(nodes.id.map((id, i) => [id, nodes.name[i]!]));
	return route.slice(1).map((to, i) => {
		const from = route[i]!;
		let best = -1;
		for (let e = 0; e < edges.length; e++) {
			const [a, b] = [edges.source[e], edges.target[e]];
			if (!((a === from && b === to) || (a === to && b === from))) continue;
			if (best < 0 || weightOf(edges, e) > weightOf(edges, best)) best = e;
		}
		const forward = best < 0 || edges.source[best] === from;
		const [here, there] = [name.get(from) ?? from, name.get(to) ?? to];
		const ends = forward ? { from: here, to: there } : { from: there, to: here };
		return {
			from: here,
			to: there,
			...told(typeOf(edges, best), descriptionOf(edges, best), ends),
			forward,
		};
	});
}

/** A path as a sentence a screen reader reads: each step said the way its relationship runs. */
export function pathSentence(steps: readonly PathStep[]): string {
	return steps
		.map(({ from, to, relation, forward }) => {
			const [a, b] = forward ? [from, to] : [to, from];
			return `${a} ${relation || 'relates to'} ${b}`;
		})
		.join('; ');
}

/** The arrow keys' way across a graph: the node nearest `from` in the direction a key points, within 60 degrees of it,
 *  the ones straight ahead before those aside; `from` itself where there is none. The canvas's y grows downward. */
export function towards(
	x: ArrayLike<number>,
	y: ArrayLike<number>,
	from: number,
	key: 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight',
): number {
	const [dx, dy] = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[
		key
	] as [number, number];
	let best = from;
	let least = Infinity;
	for (let i = 0; i < x.length; i++) {
		if (i === from) continue;
		const [ox, oy] = [x[i]! - x[from]!, y[i]! - y[from]!];
		const ahead = ox * dx + oy * dy;
		const aside = Math.abs(ox * dy - oy * dx);
		if (ahead <= 0 || aside > ahead * Math.sqrt(3)) continue;
		const cost = ahead + 2 * aside;
		if (cost < least) [best, least] = [i, cost];
	}
	return best;
}
