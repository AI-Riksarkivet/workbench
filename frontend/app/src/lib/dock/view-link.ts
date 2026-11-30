/**
 * A shared view's link, and copying it: the dataset's page naming the view (`?view=<id>`, ADR 0022), which opens it
 * for anyone who may read the dataset. Said through the views' own notices, as every act on a view is.
 */
import { resolve } from '$app/paths';
import { told } from '#lib/projects/event-words.ts';
import type { DockViews } from './views.svelte.ts';

/** The link that opens the shared view `id` of `dataset`. */
export function viewLink(dataset: string, id: string): string {
	const url = new URL(
		resolve('/datasets/[id]', { id: encodeURIComponent(dataset) }),
		location.origin,
	);
	url.searchParams.set('view', id);
	return url.href;
}

/** Show the shared view's link and copy it, saying which happened. */
export async function copyViewLink(
	views: DockViews,
	dataset: string,
	id: string,
	name: string,
): Promise<void> {
	views.showLink(id);
	try {
		await navigator.clipboard.writeText(viewLink(dataset, id));
		views.tell(told('Copied the link', name));
	} catch {
		views.report('The link could not be copied here: select it and copy it by hand.');
	}
}
