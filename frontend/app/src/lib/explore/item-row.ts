/**
 * An item's own row, read by its key (`GET /api/row`), and whether the dataset has such an item at all. A link may name
 * one it does not: mistyped, or gone since. That is no failure to read it, so it is said as what it is
 * (`NoSuchItem.svelte`), with nothing to try again.
 */
import type { Hit } from '@workbench/explorer-api';
import type { DatasetView } from '@workbench/explorer-api/descriptor';
import { rowByKey } from '#lib/api/datasets.api.ts';
import { reading } from '#lib/api/reading.ts';
import { searchOf } from '#lib/explore/filters/item-columns.ts';
import { statusOf } from '#lib/failure.ts';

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

/** Whether `read` (`itemRow`) says that the dataset holds neither the item nor its document. */
export const isMissing = (read: ReturnType<typeof itemRow> | null): boolean =>
	read !== null && !read.current && statusOf(read.error) === 404;
