/**
 * A dataset's page read as of one version of one table: `asof` in its address, `<table>@<version>@<commit time>`, or
 * `<table>@<tag>`, which is read again as the tag stands each time the address is opened. Every table is read at the
 * version it was at when that one was written (`viewer.services.history`), and every panel through the page's one seam
 * (`#lib/api/reading.ts`), as at any other versions. The parameter is the page's own: the dock's link keeps it
 * (`./link.ts`), and a saved view does not hold it.
 */
import { goto } from '$app/navigation';
import { resolve } from '$app/paths';
import { writtenVersion, type TableAt } from '#lib/api/reading.ts';

export const AS_OF = 'asof';

/** `table` at `at`, or at a tag, as an address names it. */
export const asOfVersion = (table: string, at: TableAt): string => `${table}@${writtenVersion(at)}`;
export const asOfTag = (table: string, tag: string): string => `${table}@${tag}`;

/** The address of `dataset`'s page, open now, read as of `asof`, or at the latest with null: the rest it says is kept.
 *  Made from the browser's own address, which holds what the dock wrote into it since the page was opened, as the
 *  router's `page.url` does not. */
export function asOfAddress(dataset: string, asof: string | null): string {
	const params = new URLSearchParams(location.search);
	params.delete(AS_OF);
	if (asof !== null) params.set(AS_OF, asof);
	const path = resolve('/datasets/[id]', { id: encodeURIComponent(dataset) });
	return params.size === 0 ? path : `${path}?${params}`;
}

/** Move `dataset`'s page to `asof`, or to the latest with null, as a step Back undoes. */
export const openAsOf = (dataset: string, asof: string | null): Promise<void> =>
	goto(asOfAddress(dataset, asof));
