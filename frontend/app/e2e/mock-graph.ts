// The graph doors that answer a step on a graph drawn, stood in: a node's neighbours past those drawn, the shortest paths
// between two nodes, and the rows a selection is mentioned in (`viewer.api.v1.endpoints.graph` and the set-up tables'
// `derived_views`, whose answers' shapes these are).
import { Float64, Int32, Int64, Utf8, Dictionary, type DataType } from 'apache-arrow';
import { answerBytes, part, tableOf } from './arrow-answer';

export type Entity = { id: string; name: string; type: string; mentions: number; videos: number };
export type Edge = {
	source: string;
	target: string;
	description: string;
	type: string;
	weight: number;
};
export type Graph = { entities: readonly Entity[]; edges: readonly Edge[] };

/** Neighbours an expansion adds at most: the viewer's 100, small enough here for one node to have more. */
const EXPANSION = 2;
const MOST_STEPS = 6;

/** What the overview leaves out: three ships' neighbours of the fleet, one of them joined to the harbour as well. */
const BEYOND: Graph = {
	entities: [
		{ id: 'Entity:a000000000000007', name: 'The pilot', type: 'PERSON', mentions: 3, videos: 1 },
		{
			id: 'Entity:a000000000000008',
			name: 'The customs house',
			type: 'ORG',
			mentions: 2,
			videos: 1,
		},
		{
			id: 'Entity:a000000000000009',
			name: 'The tide tables',
			type: 'WORK',
			mentions: 1,
			videos: 1,
		},
	],
	edges: ['7', '8', '9'].map((n, i) => ({
		source: 'Entity:a000000000000004',
		target: `Entity:a00000000000000${n}`,
		description: 'answers to',
		type: 'ANSWERS_TO',
		weight: 3 - i,
	})),
};

/** A graph of many relationships: eight harbours, each holding nine others of its own, every third of which has sailed to
 *  another harbour, across the picture; and of more types than the two lines of a legend hold. */
export const CROWD: Graph = (() => {
	const types = [
		'PERSON',
		'WORK',
		'ORG',
		'GEO',
		'VESSEL',
		'EVENT',
		'CONCEPT',
		'OTHER',
		...Array.from({ length: 16 }, (_, i) => `CARGO_${i + 1}`),
	];
	const id = (harbour: number, i: number): string => `Entity:${harbour % 8}-${i}`;
	const every = Array.from({ length: 80 }, (_, n) => [Math.floor(n / 10), n % 10] as const);
	const joins = (source: string, target: string, type: string): Edge => ({
		source,
		target,
		description: '',
		type,
		weight: 1,
	});
	return {
		entities: every.map(([harbour, i]) => ({
			id: id(harbour, i),
			name: i === 0 ? `Harbour ${harbour}` : `Holding ${harbour}.${i}`,
			type: types[(harbour * 3 + i) % types.length]!,
			mentions: 1,
			videos: 1,
		})),
		edges: every.flatMap(([harbour, i]) => [
			...(i > 0 ? [joins(id(harbour, 0), id(harbour, i), 'HOLDS')] : []),
			...(i > 0 && i % 3 === 0 ? [joins(id(harbour, i), id(harbour + i / 3, 0), 'SAILED_TO')] : []),
		]),
	};
})();

/** `graph` with relationships that run back along its first edge: of two kinds, which say four things. */
export const bothWays = ({ entities, edges }: Graph): Graph => ({
	entities,
	edges: [
		...edges,
		{
			source: edges[0]!.target,
			target: edges[0]!.source,
			description: 'since 1899\nin kind\nlate\nby the year',
			type: 'PAYS\nHOUSES',
			weight: 4,
		},
	],
});

/** The dataset's whole graph: what its overview draws, and what is reached from there. */
export const wholeOf = <G extends Graph>(overview: G): G =>
	overview.entities.some((e) => e.id === 'Entity:a000000000000004')
		? {
				...overview,
				entities: [...overview.entities, ...BEYOND.entities],
				edges: [...overview.edges, ...BEYOND.edges],
			}
		: overview;

const columns: Record<string, DataType> = {
	type: new Dictionary(new Utf8(), new Int32()),
	mentions: new Int64(),
	videos: new Int64(),
	id: new Utf8(),
	name: new Utf8(),
};

function answered(
	{ entities, edges }: Graph,
	{ cut = null, ...said }: Record<string, unknown> & { cut?: string | null },
	...more: Parameters<typeof answerBytes>
): Uint8Array {
	const text = Object.fromEntries(Object.entries(said).map(([k, val]) => [k, JSON.stringify(val)]));
	return answerBytes(
		part(
			tableOf(
				entities.map((e) => ({ ...e, mentions: BigInt(e.mentions), videos: BigInt(e.videos) })),
				{
					columns: ['id', 'name', 'type', 'mentions', 'videos'],
					types: columns,
					// A text is written as it is, and only where there is one; anything else as its JSON.
					metadata: { built: 'true', ...text, ...(cut === null ? {} : { cut }) },
				},
			),
			'nodes',
		),
		part(
			tableOf(edges, {
				columns: ['source', 'target', 'description', 'type', 'weight'],
				types: {
					source: new Utf8(),
					target: new Utf8(),
					description: new Utf8(),
					type: new Utf8(),
					weight: new Float64(),
				},
			}),
			'edges',
		),
		...more,
	);
}

const other = (edge: Edge, id: string): string | null =>
	edge.source === id ? edge.target : edge.target === id ? edge.source : null;

/** `id`'s neighbours past those `shown`, the heaviest first. */
export function neighboursAnswer(graph: Graph, id: string, shown: readonly string[]): Uint8Array {
	const held = new Set([id, ...shown]);
	const fresh = graph.edges
		.filter((e) => !held.has(other(e, id) ?? id))
		.sort((a, b) => b.weight - a.weight)
		.map((e) => other(e, id));
	const added = new Set(fresh.slice(0, EXPANSION));
	const drawn = new Set([...held, ...added]);
	return answered(
		{
			entities: graph.entities.filter((e) => added.has(e.id)),
			edges: graph.edges.filter(
				(e) =>
					drawn.has(e.source) &&
					drawn.has(e.target) &&
					(added.has(e.source) || added.has(e.target)),
			),
		},
		{ more: fresh.length - added.size },
	);
}

/** Every shortest path between two nodes, or, `stopped`, a search its deadline cut. */
export function pathsAnswer(graph: Graph, from: string, to: string, stopped: boolean): Uint8Array {
	let routes = [[from]];
	const seen = new Set([from]);
	for (let step = 0; step < MOST_STEPS && !routes.some((r) => r.at(-1) === to); step++) {
		routes = routes.flatMap((route) =>
			graph.edges.flatMap((e) => {
				const next = other(e, route.at(-1)!);
				return next === null || seen.has(next) ? [] : [[...route, next]];
			}),
		);
		for (const route of routes) seen.add(route.at(-1)!);
	}
	const found = stopped ? [] : routes.filter((r) => r.at(-1) === to);
	const on = new Set(found.flat());
	return answered(
		{
			entities: graph.entities.filter((e) => on.has(e.id)),
			edges: graph.edges.filter((e) => on.has(e.source) && on.has(e.target)),
		},
		{
			steps: found[0] ? found[0].length - 1 : null,
			total: found.length,
			most_steps: MOST_STEPS,
			cut: stopped ? 'the search stopped at its limit of 10 s' : null,
		},
		part(
			tableOf(
				found.flatMap((route, i) => route.map((id, step) => ({ path: i, step, id }))),
				{
					columns: ['path', 'step', 'id'],
					types: { path: new Int32(), step: new Int32(), id: new Utf8() },
				},
			),
			'paths',
		),
	);
}

/** What an answer in Cypher draws: `graph`, with `every` relationship among its nodes or those alone the query returns, and
 *  the passages it names, which no graph draws. */
export const drawnAnswer = (
	graph: Graph,
	every: boolean,
	passages: readonly string[],
): Uint8Array =>
	answered(
		graph,
		{ named: graph.entities.length, missing: 0, every },
		part(
			tableOf(
				passages.map((id) => ({ id })),
				{ columns: ['id'], types: { id: new Utf8() }, metadata: { more: '0' } },
			),
			'passages',
		),
	);

/** The rows the entities `ids` are mentioned in, each once: here the row its id's last digit numbers; `cut` says why some
 *  may be missing. */
export const rowsAnswer = (ids: readonly string[], cut: string | null): Uint8Array =>
	answerBytes(
		tableOf(
			[...new Set(ids.map((id) => id.slice(-1)))].map((row) => ({ _rowid: BigInt(row) })),
			{
				columns: ['_rowid'],
				types: { _rowid: new Int64() },
				metadata: {
					built: 'true',
					passages: String(ids.length),
					...(cut === null ? {} : { cut }),
				},
			},
		),
	);
