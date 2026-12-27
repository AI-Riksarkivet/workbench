/**
 * What a table's filters are chosen from and find, read from the viewer as the person at the version the page reads the
 * table at: the values a column holds (`GET /api/datasets/{id}/tables/{table}/values`) and every row the words and the
 * filters find (`…/matches`), which a set-up map of the table lights up.
 */
import type { Distribution } from '@workbench/atlas';
import { askFilters, type RowFilter } from '@workbench/explorer-api/row-filters';
import { query, stored } from '#lib/reads.svelte.ts';
import { DistributionAnswer } from './atlas.api.ts';
import { answerEntry, FILTERED_TIMEOUT_MS, readBytes, readJSON } from './client.ts';
import { orFail } from './datasets.api.ts';
import { RowIds } from './row-ids.ts';
import { serviceUrl } from './services.ts';

/** A table of a dataset, at the version the page reads it at (`writtenVersion`), or its latest where none does. */
export interface TableRead {
	dataset: string;
	table: string;
	version: string | null;
}

/** A door of a table's, asked `asked` at the table's version. */
function doorOf({ dataset, table, version }: TableRead, door: string, asked: URLSearchParams) {
	if (version !== null) asked.set('version', version);
	const at = `/api/datasets/${encodeURIComponent(dataset)}/tables/${encodeURIComponent(table)}`;
	return serviceUrl('viewer', `${at}/${door}?${asked}`);
}

/** Every row of a table the words `q` find and the filters admit. */
export const tableMatches = stored(
	'unchecked',
	async (
		{ q, filters, ...of }: TableRead & { q: string | null; filters: readonly RowFilter[] },
		{ signal },
	) => {
		const asked = new URLSearchParams();
		if (q !== null) asked.set('q', q);
		askFilters(asked, filters);
		const url = doorOf(of, 'matches', asked);
		const read = await readBytes(url, 'the viewer', { timeoutMs: FILTERED_TIMEOUT_MS, signal });
		return RowIds.of(answerEntry('table-matches', url, orFail(read)));
	},
);

/** The values a column holds: its most frequent with how many rows hold each, or a number's least and greatest. */
export const columnValues = query(
	'unchecked',
	async ({ column, ...of }: TableRead & { column: string }): Promise<Distribution> => {
		const url = doorOf(of, 'values', new URLSearchParams({ column }));
		return orFail(await readJSON(url, DistributionAnswer, 'the viewer'));
	},
);
