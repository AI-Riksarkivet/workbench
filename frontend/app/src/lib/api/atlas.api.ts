/**
 * The atlas, read from the viewer's atlas doors as the person.
 *
 * Points, found then fetched (`docs/design/data-path.md` §8): `GET /api/atlas/points` answers the space's manifest, one
 * Arrow row per chunk, with a strong ETag of (dataset, space, table version) and `private, no-cache`, so the browser
 * revalidates it on every use and the viewer runs the person's own read again each time. Each chunk is then fetched by
 * its id from `GET /api/atlas/points/{chunk}`, which the viewer sends `private, max-age` of a year: the id fixes the
 * bytes, so a chunk the page's store dropped is answered by the browser's own cache with no request. Every fetch is
 * still the person's read: a chunk id grants nothing.
 *
 * Status: `GET /api/atlas/status`, which declared spaces are built.
 *
 * Rows: a selection's or a point's rows by their stable `_rowid` (`POST /api/atlas/chunks`), which every
 * dataset's points carry whatever its identity key, so a point opens on any dataset. A selection is a
 * gesture, not a read anyone holds again, so it is a call on the same transport, not a cached read.
 */
import * as v from 'valibot';
import {
	atlasAssemblyOf,
	getAtlasChunks,
	getAtlasStatus,
	type AtlasAssembly,
	type ChunkRef,
	type Rows,
} from '@workbench/explorer-api';
import { query, stored } from '#lib/reads.svelte.ts';
import { orFail } from './datasets.api.ts';
import { datasetView } from './explore.api.ts';
import { answerEntry, readBytes } from './client.ts';
import { serviceUrl } from './services.ts';

const AtlasInput = v.object({ dataset: v.string(), space: v.string() });

/** One space's manifest, and the points it lists assembled as their chunks arrive, decoded with `dataset`'s own view
 *  (its identity keys and channels), never with whichever dataset is active when the answer lands. */
export const atlasManifest = stored(
	AtlasInput,
	async ({ dataset, space }): Promise<AtlasAssembly> => {
		const url = serviceUrl(
			'viewer',
			`/api/atlas/points?${new URLSearchParams({ dataset, space })}`,
		);
		const [view, read] = await Promise.all([datasetView(dataset), readBytes(url, 'the viewer')]);
		return atlasAssemblyOf(answerEntry('atlas-manifest', url, orFail(read)), view, space);
	},
);

/** How a chunk of `space`'s points in `dataset` is fetched: by its id, its fragment and its row range. */
export function atlasChunk(dataset: string, space: string) {
	return async (ref: ChunkRef, signal: AbortSignal): Promise<Uint8Array> => {
		const where = new URLSearchParams({
			dataset,
			space,
			fragment: String(ref.fragment),
			start: String(ref.start),
			end: String(ref.end),
		});
		const url = serviceUrl('viewer', `/api/atlas/points/${ref.id}?${where}`);
		return orFail(await readBytes(url, 'the viewer', { signal })).bytes;
	};
}

/** Which declared spaces are built, read for `space`'s row count too. */
export const atlasStatus = query(AtlasInput, ({ space }) => getAtlasStatus(space));

/** The rows of the points whose stable row ids are `rowids` (the viewer answers at most 1000), as columns. */
export function atlasRows(rowids: number[]): Promise<Rows> {
	return getAtlasChunks(rowids);
}
