import { linkFor } from '#lib/dock/follow-link.ts';
import { plainLinkFor } from '#lib/dock/open-dataset.ts';
import type { PageLoad } from './$types';

/**
 * What the dock opens on, read from its link (`#lib/dock/link.ts`): the link is the page's data, so a link to the same
 * dataset, which runs this load again without remounting the page, brings its panels in front too. A plain table's
 * link also carries its set-ups, its search and the node its rows were filtered to. Read only: the page that renders
 * follows it (`#lib/dock/open-dataset.ts`), never a load SvelteKit may run for a navigation it does not show.
 */
export const load: PageLoad = async ({ url, parent }) => {
	const { view } = await parent();
	return { link: view !== null ? linkFor(view, url.searchParams) : plainLinkFor(url.searchParams) };
};
