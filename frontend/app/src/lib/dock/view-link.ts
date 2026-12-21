/**
 * A shared view's link: the dataset's page naming the view (`?view=<id>`, ADR 0022), which opens it for anyone who may
 * read the dataset.
 */
import { resolve } from '$app/paths';

/** The link that opens the shared view `id` of `dataset`. */
export function viewLink(dataset: string, id: string): string {
	const url = new URL(
		resolve('/datasets/[id]', { id: encodeURIComponent(dataset) }),
		location.origin,
	);
	url.searchParams.set('view', id);
	return url.href;
}
