/**
 * An item's own row, read by its key (`GET /api/row`), and whether the dataset has such an item at all. A link may name
 * one it does not, or a part its document does not have: mistyped, or gone since. That is no failure to read it, so the
 * Player, Row and Similar say it as what it is (`NoSuchItem.svelte`), with nothing to try again.
 */
import type { Hit } from '@workbench/explorer-api';
import type { DatasetView } from '@workbench/explorer-api/descriptor';
import { rowByKey } from '#lib/api/datasets.api.ts';
import { reading } from '#lib/api/reading.ts';
import { searchOf } from '#lib/explore/filters/item-columns.ts';
import { statusOf } from '#lib/failure.ts';
import { WHOLE_DOCUMENT } from '#lib/item-name.ts';

/** `hit`'s key, a value for each of the view's key fields. */
export const keyOf = (view: DatasetView, hit: Hit): string[] =>
	view.keyFields.map((field) => String(hit[field] ?? ''));

/** The read of the row `hit` is of, or of its document where no row carries its key. */
export const itemRow = (view: DatasetView, hit: Hit) =>
	rowByKey({
		dataset: view.id,
		key: keyOf(view, hit),
		search: searchOf(view, hit),
		at: reading.at(view.id),
	});

/** What a link names that is not there, in the words it is said in. */
export interface Missing {
	named: string[];
	title: string;
	where: string;
	/** The document is there, and only the part of it named is not. */
	part: boolean;
}

/** What `read` (`itemRow`) says the dataset does not have: the item and its document, or the part of a document whose own
 *  row was answered in its place; null where it is there, or not known yet. A key of zeros after the document's is the
 *  document opened as a whole (`explore.playerRow`), which has no row of parts to be missing from. */
export function missingItem(
	view: DatasetView,
	hit: Hit,
	read: ReturnType<typeof itemRow> | null,
): Missing | null {
	if (read === null) return null;
	const named = keyOf(view, hit);
	if (!read.current)
		return statusOf(read.error) === 404
			? { named, title: 'No such item', where: 'This dataset', part: false }
			: null;
	const row = read.current;
	const whole = hit[WHOLE_DOCUMENT] === true || named.slice(1).every((value) => value === '0');
	if (whole || view.searchTables.some((search) => search.row_table === row.table)) return null;
	const title = view.mediaKind === 'image' ? 'No such page' : 'No such part';
	return { named, title, where: 'This document', part: true };
}
