/**
 * What a graph shows after its reader's steps on it, the pure part of `./graph-steps.svelte.ts`: the graph answered
 * first, what each expansion added, the paths found, and the node it is narrowed to. Nothing is taken out of an answer;
 * what is not shown is only left out of what is drawn.
 */
import type { GraphEdges, GraphNodes } from '@workbench/explorer-api';
import type { FoundPaths, GraphPart, Grown } from '#lib/api/graph.api.ts';
import { relationName } from './graph-look.ts';

/** What expanding a node added. */
export interface Expansion extends Grown {
	of: string;
}

/** What the reader made of a graph: one state of the view, which undo goes back to whole. */
export interface GraphState {
	base: GraphPart;
	expansions: readonly Expansion[];
	/** The node shown with its neighbours alone. */
	only: string | null;
	paths: FoundPaths | null;
}

/** An edge's identity among several answers: its two ends and what it is called, which every answer has alike. */
const edgeKey = (edges: GraphEdges, e: number): string =>
	`${edges.source[e]}\u0000${edges.target[e]}\u0000${edges.type[e]}\u0000${edges.description[e]}`;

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
			mentions: Float64Array.from(at, ([n, i]) => n.mentions[i] ?? 0),
			videos: Float64Array.from(at, ([n, i]) => n.videos[i] ?? 0),
		},
		edges: {
			length: between.length,
			source: between.map(([l, e]) => l.source[e]!),
			target: between.map(([l, e]) => l.target[e]!),
			description: between.map(([l, e]) => l.description[e]!),
			type: between.map(([l, e]) => l.type[e]!),
			weight: Float64Array.from(between, ([l, e]) => l.weight[e] ?? 0),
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
export function visible({ base, expansions, only, paths }: GraphState): GraphPart {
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

/** One step of a path: what joins a node to the next, and whether it runs that way (or back). */
export interface PathStep {
	from: string;
	to: string;
	relation: string;
	/** What the relationship says of the two, where its description says more than its name. */
	said: string;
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
			if (best < 0 || edges.weight[e]! > edges.weight[best]!) best = e;
		}
		const relation = best < 0 ? '' : relationName(edges.type[best]!, edges.description[best]!);
		return {
			from: name.get(from) ?? from,
			to: name.get(to) ?? to,
			relation,
			said: best < 0 || edges.description[best] === relation ? '' : edges.description[best]!,
			forward: best < 0 || edges.source[best] === from,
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
