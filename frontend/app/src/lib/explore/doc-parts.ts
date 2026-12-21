/**
 * A document's parts as the viewer's `/api/doc-chunks` answers them: its rows in order (its pages, or a recording's
 * segments), each carrying the key fields AFTER the document key and not the document key itself, which the
 * document's id already says.
 */
import type { Row } from '@workbench/explorer-api';
import { SvelteMap } from 'svelte/reactivity';

/** The part of `DatasetView` this reads, declared structurally so it needs no descriptor. */
export interface PartKeys {
	readonly keyFields: string[];
	readonly docKeyField: string;
}

/** Where `row` is among its document's `parts`, matched on the key fields after the document key; -1 if absent. */
export function partIndexOf(view: PartKeys, parts: readonly Row[], row: Row): number {
	const keys = view.keyFields.filter((k) => k !== view.docKeyField);
	if (keys.length === 0) return -1;
	return parts.findIndex((part) => keys.every((k) => String(part[k]) === String(row[k])));
}

/**
 * The page a reader turned to in each opened row, for the session: a viewer mounts again when the dock moves or
 * maximizes its panel, and the reader stays where they were. Keyed by the dataset and the opened row.
 */
export const turnedTo = new SvelteMap<string, number>();

/** What a page turned to is remembered by (`turnedTo`): the dataset and the row opened. */
export const openedKey = (
	view: { readonly id: string; rowKey(row: Row): string },
	row: Row,
): string => `${view.id}\u0000${view.rowKey(row)}`;

/** What `pageShown` reads of a dataset's view. */
export interface PagedView extends PartKeys {
	readonly mediaKind: 'image' | 'audio' | 'video' | 'none';
}

/**
 * The page the player shows of the row `opened` opened (`row`), an index into its document's `parts`, or -1 where it
 * shows the row itself: a still-image document is read a page at a time, starting on the row's own page, and stays on
 * the page the reader turned to (`turnedTo`). A recording's parts are no pages: it shows the row opened. The player and
 * the Row panel both read it, so Row shows the row the player shows.
 */
export function pageShown(
	view: PagedView,
	parts: readonly Row[],
	row: Row,
	opened: string,
): number {
	const own = view.mediaKind === 'image' ? partIndexOf(view, parts, row) : -1;
	return own < 0 ? -1 : Math.min(parts.length - 1, turnedTo.get(opened) ?? own);
}
