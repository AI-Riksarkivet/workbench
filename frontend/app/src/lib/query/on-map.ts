/**
 * An answer's items shown on the map: a query whose answer holds every column the dataset's items are named by names
 * items, which are then the panels' one selection, lit on the Atlas and listed in Results until the reader removes them.
 * A saved view keeps the query, never what it answered, and asks it again as it is applied.
 */
import { ApiError } from '@workbench/explorer-api';
import type { DatasetView } from '@workbench/explorer-api/descriptor';
import { answeredItems, type Asked, type QueryPage } from '#lib/api/query.api.ts';
import { reading } from '#lib/api/reading.ts';
import { counted } from '#lib/dock/panel-footer.ts';
import { explore } from '#lib/explore/explore.svelte.ts';

/** Whether an answer of `columns` names items of the dataset's that its map can light. */
export const namesItems = (
	view: Pick<DatasetView, 'keyFields' | 'atlasSpaces' | 'defaultSearchTable'> | null,
	columns: readonly { name: string }[],
): boolean =>
	view !== null &&
	view.atlasSpaces.length > 0 &&
	view.defaultSearchTable != null &&
	view.keyFields.every((field) => columns.some(({ name }) => name === field));

/** Show the items of `asked`'s answer in place of the search: `answer` names the one the viewer keeps, or null has it
 *  asked. */
export function showItems(
	dataset: string,
	asked: Asked,
	answer: QueryPage['answer'] | null = null,
): Promise<void> {
	const what = asked.text.replace(/\s+/g, ' ').trim();
	// The answer kept is of the versions read now: asked for again, on Refresh, the query is run again.
	let kept = answer;
	return explore.showSelection({ of: 'query', what, asked }, async () => {
		const read = await answeredItems(
			{ dataset, versions: reading.versions(dataset), asked, answer: kept },
			new AbortController().signal,
		);
		if (!read.ok) throw new ApiError(read.status, read.detail);
		kept = null;
		const { rowids, named, missing } = read.data;
		const cut =
			missing === 0
				? null
				: `${missing.toLocaleString()} of the ${counted(named, 'item')} the answer names are not in this dataset’s table of items`;
		return { rowids, cut };
	});
}
