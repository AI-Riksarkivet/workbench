import { datasetFacts, factsAsOf } from '#lib/api/datasets.api.ts';
import { datasetView, heldView } from '#lib/api/explore.api.ts';
import { reading, versionsOf } from '#lib/api/reading.ts';
import { AS_OF } from '#lib/dock/as-of.ts';
import { isVersionGone } from '#lib/api/version-gone.svelte.ts';
import { failureText, statusOf, timedOut } from '#lib/failure.ts';
import type { LayoutLoad } from './$types';

/**
 * The dataset every page under `/datasets/[id]` reads: its facts, and its descriptor's view when it carries one. A
 * descriptor the reader cannot read is the layout's own "no such dataset" state, not an error page: the sidebar and
 * the way back stay. A viewer that did not answer (none came, or a 502, 503 or 504, its own when it is busy) is told apart
 * from that, since the dataset may well exist: `unanswered`, with a way to try again.
 *
 * The dataset's facts are read first: one that carries no workbench descriptor is shown as a plain table and its
 * descriptor is never asked for. A descriptor refused because the versions the facts name are gone (cleanup removed one
 * since the reader's open read them) is `gone`: the dataset is there, and its page offers the Refresh that reads it at
 * its latest, never the "no such dataset" state.
 *
 * An address that names a version (`?asof=`, `#lib/dock/as-of.ts`) reads the facts as of it, and everything after them
 * at the versions they name. One that is gone is `gone` too, with no facts: the page says which, and offers the latest.
 *
 * The load only reads and returns: it opens nothing. SvelteKit runs it for a hover's preload, out of order, and for
 * navigations it never shows, so the dataset is made the explorer's and the plain table's only by the layout that
 * renders this result (`DatasetScope.svelte`, `#lib/dock/open-dataset.ts`).
 */

/** Whether a failed read leaves open what was asked, rather than that the viewer answered no. */
function unanswered(err: unknown): boolean {
	const status = statusOf(err);
	return status === null
		? timedOut(err) || err instanceof TypeError
		: [502, 503, 504].includes(status);
}

export const load: LayoutLoad = async ({ params, url, parent }) => {
	// SvelteKit runs a layout's load beside its parent's: wait for the root layout's sign-in and the
	// transport it installs, or the descriptor goes out with no credential and is refused.
	await parent();
	const id = params.id;
	const table = url.searchParams.get('table');
	const asof = url.searchParams.get(AS_OF);
	const shown = { id, table, asof, failure: null, unanswered: false, gone: false };
	let facts: Awaited<ReturnType<typeof datasetFacts>> | null = null;
	try {
		// What the page's own act just read again (a Refresh, a description saved) is shown as it was answered.
		const asRead = asof === null && reading.isAsRead(id);
		facts = await (asof !== null
			? factsAsOf({ id, asof })
			: asRead
				? datasetFacts.held(id)
				: datasetFacts(id));
		if (!facts.stamped) return { ...shown, view: null, facts };
		// The versions the page will read at, named before the page that shows them is mounted (`#lib/api/reading.ts`).
		const view = await (asRead ? heldView : datasetView)(id, versionsOf(facts));
		return { ...shown, view, facts };
	} catch (err) {
		if (isVersionGone(err) && (facts !== null || asof !== null))
			return { ...shown, gone: true, view: null, facts };
		return {
			id,
			table,
			asof,
			failure: failureText(err),
			unanswered: unanswered(err),
			gone: false,
			view: null,
			facts: null,
		};
	}
};
