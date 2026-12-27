/**
 * The explorer's reads, declared on the app's data layer (`reads.svelte.ts`): the dataset's view (its
 * descriptor, wrapped for the renderers), a search, a page of documents, a document's chunks and
 * speaker turns, the filterable columns and the viewer's health.
 * Each goes through `@workbench/explorer-api` on the app's transport (`explorer.ts`), so the call is the
 * one DPoP seam's, with a read's timeout.
 *
 * A search that carries a FILE (an image to search by) is not one of these: a file is no argument a read can be keyed by, so `explore.svelte.ts` calls the
 * client for it directly, on the same transport.
 */
import * as v from 'valibot';
import {
	endedBy,
	getDatasetView,
	getDiarization,
	getDocChunks,
	getDocument,
	getHealth,
	listColumns,
	listDocuments,
	listNeighbours,
	listRows,
	search,
	type SearchSpec,
} from '@workbench/explorer-api';
import { query, stored } from '#lib/reads.svelte.ts';
import type { RowFilter } from '@workbench/explorer-api/row-filters';
import { readsAtLatest } from './datasets.api.ts';
import { forgetOtherVersions, reading } from './reading.ts';

const descriptorAt = query(v.object({ id: v.string(), at: v.array(v.string()) }), ({ id, at }) =>
	getDatasetView(id, false, { latest: readsAtLatest(id), at }),
);
forgetOtherVersions(descriptorAt, ({ id, at }) => ({ dataset: id, at: at.join(',') }));

/** The dataset's descriptor as the renderers read it, held per (dataset, versions): its tables at `at`, the versions its
 *  page reads it at (`./reading.ts`; the page's load names those of the facts it opened with, before the page is shown),
 *  so the descriptor and every panel read one moment of the dataset. Off the page (a project's canvas, its grid) `at` is
 *  none: the tables at the versions the reader's open holds, or at their latest for a dataset this page life has read so
 *  (`readsAtLatest`), never a version a page pinned. A dataset the reader may not see is the viewer's refusal, as the
 *  read's error. */
export function datasetView(id: string, at: readonly string[] = reading.versions(id)) {
	return descriptorAt({ id, at: [...at] });
}

/** The descriptor `dataset`'s page is shown by, as it is held: decoding an answer of the page's asks for no other. */
export const heldView = (id: string, at: readonly string[] = reading.versions(id)) =>
	descriptorAt.held({ id, at: [...at] });

/** A search with no file attached. `dataset` keys the read: the client reads the active view's. */
export const searchHits = stored(
	'unchecked',
	({ spec }: { dataset: string; spec: Omit<SearchSpec, 'image'> }, { signal }) =>
		search(spec, endedBy(signal)),
);

/** One page of the dataset's documents, the browse list shown before any search. */
export const documentsPage = stored(
	v.object({ dataset: v.string(), page: v.number(), perPage: v.number() }),
	({ page, perPage }) => listDocuments(page, perPage),
);

/** One page of the dataset's rows that meet every filter: the browse list of a dataset whose items are its rows (it
 *  declares no document), and what a filter alone lists of any. */
export const rowsPage = stored(
	'unchecked',
	(
		{
			page,
			perPage,
			filters,
		}: {
			dataset: string;
			page: number;
			perPage: number;
			filters: readonly RowFilter[];
		},
		{ signal },
	) => listRows(page, perPage, filters, endedBy(signal)),
);

/** The items nearest one, by its key, at the versions the page reads (`at`, which the address names). */
export const neighboursOf = stored(
	'unchecked',
	({ key, n }: { dataset: string; key: readonly string[]; n: number; at: string }) =>
		listNeighbours(key, n),
);

/** One document's chunks, in order: the player's transcript and timeline. */
export const documentChunks = stored(
	v.object({ dataset: v.string(), docId: v.string() }),
	({ docId }) => getDocChunks(docId),
);

/** One document's display fields, for an item opened from a link (its key alone). */
export const documentRow = stored(
	v.object({ dataset: v.string(), docId: v.string() }),
	({ docId }) => getDocument(docId),
);

/** One document's speaker turns, where the dataset declares diarization. */
export const speakerTurns = stored(
	v.object({ dataset: v.string(), docId: v.string() }),
	({ docId }) => getDiarization(docId),
);

/** The columns a filter of the dataset's items may name (`GET /api/columns`). */
const columnsAt = query(v.object({ dataset: v.string(), at: v.string() }), () => listColumns());
export const filterColumns = (dataset: string) => columnsAt({ dataset, at: reading.at(dataset) });

/** Whether the viewer reaches its encoders: the search modes that need one wait for it. */
export const serviceHealthRead = query(() => getHealth());
