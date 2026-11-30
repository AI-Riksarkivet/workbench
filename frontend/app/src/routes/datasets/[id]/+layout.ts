import { ApiError } from '@workbench/explorer-api';
import { datasetFacts } from '#lib/api/datasets.api.ts';
import { datasetView } from '#lib/api/explore.api.ts';
import { failureText } from '#lib/failure.ts';
import type { LayoutLoad } from './$types';

/**
 * The dataset every page under `/datasets/[id]` reads: its facts, and its descriptor's view when it carries one. A
 * descriptor the reader cannot read is the layout's own "no such dataset" state, not an error page: the sidebar and
 * the way back stay. A viewer that could not be reached (no answer, or a gateway's 502, 503 or 504) is told apart from
 * that, since the dataset may well exist: `unreachable`, with a way to try again.
 *
 * The dataset's facts are read first: one that carries no workbench descriptor is shown as a plain table and its
 * descriptor is never asked for.
 *
 * The load only reads and returns: it opens nothing. SvelteKit runs it for a hover's preload, out of order, and for
 * navigations it never shows, so the dataset is made the explorer's and the plain table's only by the layout that
 * renders this result (`DatasetScope.svelte`, `#lib/dock/open-dataset.ts`).
 */

/** Whether a failed read means the viewer was not reached, rather than that it answered no. */
function unreachable(err: unknown): boolean {
	if (err instanceof ApiError) return [502, 503, 504].includes(err.status);
	return err instanceof TypeError;
}

export const load: LayoutLoad = async ({ params, url, parent }) => {
	// SvelteKit runs a layout's load beside its parent's: wait for the root layout's sign-in and the
	// transport it installs, or the descriptor goes out with no credential and is refused.
	await parent();
	const id = params.id;
	const table = url.searchParams.get('table');
	try {
		const facts = await datasetFacts(id);
		if (!facts.stamped) return { id, table, failure: null, unreachable: false, view: null, facts };
		const view = await datasetView(id);
		return { id, table, failure: null, unreachable: false, view, facts };
	} catch (err) {
		return {
			id,
			table,
			failure: failureText(err),
			unreachable: unreachable(err),
			view: null,
			facts: null,
		};
	}
};
