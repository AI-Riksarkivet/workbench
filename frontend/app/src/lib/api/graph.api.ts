/**
 * The knowledge graph, read from the viewer's graph doors as the person (`/api/graph/*`): whether the
 * dataset's graph is built, a subgraph (the overview, or one entity's neighbourhood), one entity with its
 * passages and neighbours, and the entities whose names match a few letters.
 *
 * The Cypher console is not a read: it runs what the person wrote, and pressing Run again must run it
 * again, so it is a call (`runCypher`) and never cached. It changes nothing, so it is no write either,
 * and the activity log does not list it.
 */
import * as v from 'valibot';
import {
	cypherOf,
	getGraphEntity,
	getGraphStatus,
	getGraphSubgraph,
	graphEdgesOf,
	graphNodesOf,
	searchGraphEntities,
	type GraphCypherResponse,
	type GraphEdges,
	type GraphNodes,
	type Rows,
} from '@workbench/explorer-api';
import type { Entry } from '@workbench/explorer-api/store';
import { query, stored } from '#lib/reads.svelte.ts';
import { orFail } from './datasets.api.ts';
import { answerEntry, readBytes, type ApiResult } from './client.ts';
import { forgetOtherVersions, reading } from './reading.ts';
import { serviceUrl } from './services.ts';

/** `dataset` keys each read (the client reads the active view's), and `at`, the versions the page reads it at
 *  (`./reading.ts`): a page read again at newer versions reads each again. */
const graphStatusAt = query(v.object({ dataset: v.string(), at: v.string() }), () =>
	getGraphStatus(),
);
forgetOtherVersions(graphStatusAt, (input) => input);
export const graphStatus = (dataset: string) => graphStatusAt({ dataset, at: reading.at(dataset) });

export const graphSubgraph = stored(
	v.object({
		dataset: v.string(),
		at: v.string(),
		entityId: v.nullable(v.string()),
		limit: v.number(),
	}),
	({ entityId, limit }) => getGraphSubgraph(entityId ?? undefined, limit),
);

export const graphEntity = stored(
	v.object({ dataset: v.string(), at: v.string(), entityId: v.string() }),
	({ entityId }) => getGraphEntity(entityId),
);

export const graphMatches = stored(
	v.object({ dataset: v.string(), at: v.string(), q: v.string() }),
	({ q }) => searchGraphEntities(q),
);

/** A graph, or a part of one, as an answer holds it. */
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
	from: string;
	to: string;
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

/** What a graph answer says on its first part, checked where it is read. */
const GrownMeta = v.object({ more: v.number() });
const PathsMeta = v.object({
	total: v.number(),
	steps: v.nullable(v.number()),
	most_steps: v.number(),
});

function partsOf(entry: Entry, door: string): { nodes: Rows; part: GraphPart } {
	const [nodes, edges] = [entry.part('nodes'), entry.part('edges')];
	if (!nodes || !edges) throw new Error(`${door} did not answer nodes and edges`);
	return { nodes, part: { nodes: graphNodesOf(nodes), edges: graphEdgesOf(edges) } };
}

/** A read that grows a graph: a POST, for it names every node drawn. */
export async function grownFrom(url: string, body: unknown): Promise<Grown> {
	const json = JSON.stringify(body);
	const read = await readBytes(url, 'the viewer', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: json,
	});
	const entry = answerEntry('graph-neighbours', `${url} ${json}`, orFail(read));
	const { nodes, part } = partsOf(entry, 'the graph’s neighbours');
	return { part, more: v.parse(GrownMeta, { more: nodes.metaJson('more') }).more };
}

/** The paths an answer holds, read from its `paths` part: a row per node of each, in order. */
export function pathsOf(entry: Entry, from: string, to: string): FoundPaths {
	const { nodes, part } = partsOf(entry, 'the graph’s paths');
	const said = v.parse(
		PathsMeta,
		Object.fromEntries(Object.keys(PathsMeta.entries).map((k) => [k, nodes.metaJson(k)])),
	);
	const rows = entry.part('paths');
	const ids = rows?.texts('id') ?? [];
	const routes: string[][] = [];
	rows?.numbers('path').forEach((path, i) => (routes[path] ??= []).push(ids[i] ?? ''));
	const { total, steps, most_steps: mostSteps } = said;
	return { from, to, part, routes, total, steps, mostSteps, cut: nodes.meta('cut') };
}

/** An entity's neighbours past those `shown` (`POST /api/graph/neighbours`): asked again each time, for what is shown
 *  differs each time. */
export const graphNeighbours = (
	dataset: string,
	entityId: string,
	shown: readonly string[],
	limit: number,
): Promise<Grown> =>
	grownFrom(serviceUrl('viewer', `/api/graph/neighbours?${new URLSearchParams({ dataset })}`), {
		entity_id: entityId,
		shown,
		limit,
	});

/** The shortest paths between two entities (`GET /api/graph/paths`). */
export const graphPaths = stored(
	v.object({ dataset: v.string(), at: v.string(), from: v.string(), to: v.string() }),
	async ({ dataset, from, to }) => {
		const url = serviceUrl(
			'viewer',
			`/api/graph/paths?${new URLSearchParams({ dataset, from, to })}`,
		);
		const entry = answerEntry('graph-paths', url, orFail(await readBytes(url, 'the viewer')));
		return entry.derive('graph-paths', () => pathsOf(entry, from, to));
	},
);

/** The dataset's rows a selection of entities is mentioned in, by their row ids (`POST /api/graph/rows`), and how many
 *  passages of the graph mention them. */
export async function graphRows(
	dataset: string,
	entityIds: readonly string[],
): Promise<{ rowids: number[]; cut: string | null }> {
	const url = serviceUrl('viewer', `/api/graph/rows?${new URLSearchParams({ dataset })}`);
	const body = JSON.stringify({ entity_ids: entityIds });
	const read = await readBytes(url, 'the viewer', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body,
	});
	const { rows } = answerEntry('graph-rows', `${url} ${body}`, orFail(read));
	const cut =
		rows.meta('built') === 'true' ? rows.meta('cut') : 'the dataset’s graph is not built yet';
	return { rowids: Array.from(rows.numbers('_rowid')), cut };
}

/** The rows the viewer's console answers at most. */
const CYPHER_LIMIT = 200;

/** Run one Cypher query against `dataset`'s graph. A refusal or an unreachable viewer is the result's
 *  failure, never a throw. */
export async function runCypher(
	dataset: string,
	cypher: string,
): Promise<ApiResult<GraphCypherResponse>> {
	const url = serviceUrl('viewer', `/api/graph/cypher?${new URLSearchParams({ dataset })}`);
	const body = JSON.stringify({ query: cypher, limit: CYPHER_LIMIT });
	const read = await readBytes(url, 'the viewer', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body,
	});
	if (!read.ok) return read;
	try {
		// Running it again runs it again: an answer of its own each time, never the one held.
		return {
			ok: true,
			data: cypherOf(answerEntry('cypher', `${url} ${body}`, { ...read.data, etag: null })),
		};
	} catch (err) {
		return {
			ok: false,
			status: 502,
			detail: `the viewer answered no Arrow stream: ${String(err)}`,
		};
	}
}
