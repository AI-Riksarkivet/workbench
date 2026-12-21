/**
 * The knowledge graph, read from the viewer's graph doors as the person (`/api/graph/*`): whether the
 * dataset's graph is built, a subgraph (the overview, or one entity's neighbourhood), one entity with its
 * clips and neighbours, and the entities whose names match a few letters.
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
	searchGraphEntities,
	type GraphCypherResponse,
} from '@workbench/explorer-api';
import { query, stored } from '#lib/reads.svelte.ts';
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
