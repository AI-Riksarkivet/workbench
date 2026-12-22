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

/** What follows the address of the page at `url` read as of `asof`, or at the latest with null: the rest it says is
 *  kept. */
export function asOfQuery(url: Pick<URL, 'search'>, asof: string | null): string {
	const params = new URLSearchParams(url.search);
	params.delete(AS_OF);
	if (asof !== null) params.set(AS_OF, asof);
	const query = params.toString();
	return query === '' ? '' : `?${query}`;
}

/** Move `dataset`'s page at `url` to `asof`, or to the latest with null, as a step Back undoes. */
export const openAsOf = (
	url: Pick<URL, 'search'>,
	dataset: string,
	asof: string | null,
): Promise<void> =>
	goto(`${resolve('/datasets/[id]', { id: encodeURIComponent(dataset) })}${asOfQuery(url, asof)}`);
