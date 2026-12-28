/**
 * The atlas, read from the viewer's atlas doors as the person.
 *
 * Points, found then fetched (`docs/design/data-path.md` §8): `GET /api/atlas/points` answers the space's manifest, one
 * Arrow row per chunk, with a strong ETag of (dataset, space, table version) and `private, no-cache`, so the browser
 * revalidates it on every use and the viewer runs the person's own read again each time. A space past the points a page
 * reads whole is drawn first from its sample, `GET /api/atlas/sample`, tagged the same way. Each chunk is then fetched by
 * its id from `GET /api/atlas/points/{chunk}`, which the viewer sends `private, max-age` of a year: the id fixes the
 * bytes, so a chunk the page's store dropped is answered by the browser's own cache with no request. Every fetch is
 * still the person's read: a chunk id grants nothing.
 *
 * Status: `GET /api/atlas/status`, which declared spaces are built.
 *
 * Rows: a selection's or a point's rows by their stable `_rowid` (`POST /api/atlas/chunks`), which every
 * dataset's points carry whatever its identity key, so a point opens on any dataset. A selection is a
 * gesture, not a read anyone holds again, so it is a call on the same transport, not a cached read.
 *
 * Matches: every point a search by words and its filters find, by row id (`GET /api/atlas/matches`, `./row-ids.ts`).
 *
 * Spreads: how a column's values are spread over a space's table, or over the points selected of it
 * (`/api/atlas/distribution`), for the statistics of a selection.
 */
import * as v from 'valibot';
import {
	atlasAssemblyOf,
	atlasManifestOf,
	isSampled,
	type AtlasAssembly,
	type PointShape,
} from '@workbench/atlas/points';
import type { Distribution, ReadDistribution } from '@workbench/atlas';
import { endedBy, getAtlasChunks, getAtlasStatus } from '@workbench/explorer-api';
import type { ChunkRef } from '@workbench/arrow/chunks';
import type { DatasetView } from '@workbench/explorer-api/descriptor';
import type { Rows } from '@workbench/arrow/rows';
import { query, stored } from '#lib/reads.svelte.ts';
import { askFilters, type RowFilter } from '@workbench/explorer-api/row-filters';
import { orFail } from './datasets.api.ts';
import { heldView } from './explore.api.ts';
import { answerEntry, readBytes, readJSON } from './client.ts';
import { forgetOtherVersions, reading, withVersions } from './reading.ts';
import { RowIds } from './row-ids.ts';
import { serviceUrl } from './services.ts';

/** How `view` names a point of `space`: by its key as its rows are named, grouped by document. */
const shapeOf = (view: DatasetView, space: string): PointShape => ({
	identity: view.keyFields,
	document: view.docKeyField,
	clustered: Boolean(view.atlasSpace(space)?.cluster),
	channels: view.atlasChannels(space),
	topics: view.atlasSpace(space)?.topics ?? [],
});

const AtlasInput = v.object({ dataset: v.string(), space: v.string() });

/** One space's manifest, and the points it lists assembled as their chunks arrive (after its sample, where the space is
 *  past what a page reads whole), decoded with `dataset`'s own view (its identity keys and channels), never with
 *  whichever dataset is active when the answer lands. */
export const atlasManifest = stored(
	AtlasInput,
	async ({ dataset, space }): Promise<AtlasAssembly> => {
		const query = new URLSearchParams({ dataset, space });
		const url = serviceUrl('viewer', `/api/atlas/points?${query}`);
		const [view, read] = await Promise.all([heldView(dataset), readBytes(url, 'the viewer')]);
		const manifest = answerEntry('atlas-manifest', url, orFail(read));
		const shape = shapeOf(view, space);
		const planned = atlasManifestOf(manifest);
		if (!isSampled(planned)) return atlasAssemblyOf(manifest, space, shape);
		// The sample of the version the chunks were planned at, so its points fall in those chunks.
		const at = new URLSearchParams({ dataset, space, version: planned.version ?? '' });
		const sampleUrl = serviceUrl('viewer', `/api/atlas/sample?${at}`);
		const sample = answerEntry(
			'atlas-sample',
			sampleUrl,
			orFail(await readBytes(sampleUrl, 'the viewer')),
		);
		return atlasAssemblyOf(manifest, space, shape, sample);
	},
);

/** How a chunk of `space`'s points in `dataset`, a map drawn from `table`, is fetched: by its id, its fragment and its row
 *  range, at the version the page reads that table at. No other table is named, since a browser keeps a chunk by its whole
 *  address: one naming them all would be fetched again after a write to any of them. What describes the map may be
 *  stamped on another table, though, and have changed since the page read it: the viewer then finds no such chunk, and it
 *  is asked for at every table's version. Whichever finds it, its id fixes its bytes. */
export function atlasChunk(dataset: string, space: string, table: string) {
	return async (ref: ChunkRef, signal: AbortSignal): Promise<Uint8Array> => {
		const where = new URLSearchParams({
			dataset,
			space,
			fragment: String(ref.fragment),
			start: String(ref.start),
			end: String(ref.end),
		});
		const path = `/api/atlas/points/${ref.id}?${where}`;
		const own = reading.versions(dataset).filter((at) => at.startsWith(`${table}@`));
		// An address that names a version already is left as it is; any other is given every table's (`serviceUrl`).
		const narrow = serviceUrl('viewer', withVersions(path, own));
		const whole = serviceUrl('viewer', path);
		const found = await readBytes(narrow, 'the viewer', { signal });
		if (found.ok || found.status !== 404 || narrow === whole) return orFail(found).bytes;
		return orFail(await readBytes(whole, 'the viewer', { signal })).bytes;
	};
}

const atlasStatusAt = query(
	v.object({ dataset: v.string(), space: v.string(), at: v.string() }),
	({ space }) => getAtlasStatus(space),
);
forgetOtherVersions(atlasStatusAt, (input) => input);

/** Which declared spaces are built, read for `space`'s row count too, at the versions the page reads `dataset` at
 *  (`./reading.ts`): a page read again at newer versions reads it again. */
export const atlasStatus = ({ dataset, space }: { dataset: string; space: string }) =>
	atlasStatusAt({ dataset, space, at: reading.at(dataset) });

/** The rows of the points whose stable row ids are `rowids` (the viewer answers at most 1000), as columns. */
export function atlasRows(rowids: number[], signal?: AbortSignal): Promise<Rows> {
	return getAtlasChunks(rowids, signal && endedBy(signal));
}

/** What a match on the map asks: words, as a search by keyword finds them, and filters. */
export interface MatchAsked {
	dataset: string;
	space: string;
	/** The searchable table whose items match, the dataset's default where null. */
	table: string | null;
	q: string;
	phrase: boolean;
	fuzziness: number;
	filters: readonly RowFilter[];
}

/** Every point of a space whose item the words find and the filters admit. */
export const atlasMatches = stored(
	'unchecked',
	async ({ dataset, space, table, q, phrase, fuzziness, filters }: MatchAsked, { signal }) => {
		const asked = new URLSearchParams({ dataset, space });
		if (table !== null) asked.set('table', table);
		if (q) {
			asked.set('q', q);
			if (phrase) asked.set('phrase', 'true');
			if (fuzziness > 0) asked.set('fuzziness', String(fuzziness));
		}
		askFilters(asked, filters);
		const url = serviceUrl('viewer', `/api/atlas/matches?${asked}`);
		const read = await readBytes(url, 'the viewer', { signal });
		return RowIds.of(answerEntry('atlas-matches', url, orFail(read)));
	},
);

const count = v.pipe(v.number(), v.integer(), v.minValue(0));
export const DistributionAnswer: v.GenericSchema<unknown, Distribution> = v.object({
	column: v.string(),
	kind: v.picklist(['number', 'category']),
	whole: v.boolean(),
	edges: v.array(v.number()),
	least: v.nullable(v.number()),
	greatest: v.nullable(v.number()),
	categories: v.array(v.string()),
	counts: v.array(count),
	others: count,
	missing: count,
	read: count,
	rows: count,
	gone: count,
	cut: v.array(v.picklist(['rows', 'bytes', 'seconds'])),
});

/** How a column of the items of `dataset`'s map `space` is spread, over all of them or over some by their row ids: a
 *  read sent again where the viewer is busy, the one over a selection too, which changes nothing. */
export function atlasDistribution(dataset: string, space: string): ReadDistribution {
	return async (column, selected, signal) => {
		const query = new URLSearchParams({ dataset, space, column });
		const init =
			selected === null
				? { signal }
				: {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify(selected),
						repeatable: true,
						signal,
					};
		const url = serviceUrl('viewer', `/api/atlas/distribution?${query}`);
		return orFail(await readJSON(url, DistributionAnswer, 'the viewer', init));
	};
}
