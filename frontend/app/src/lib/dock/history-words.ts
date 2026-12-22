/**
 * What a table's history says of a version, in words: what was done to the table, and how many rows that left. Pure, so
 * each wording is held by its unit test; `TableHistory.svelte` draws them.
 */
import type { HistoryVersion } from '#lib/api/datasets.api.ts';
import { counted } from './panel-footer.ts';

/** Lance's operations (`lance_docs/lance/format/table/transaction.md`) as a person reads them. */
const DONE: Readonly<Record<string, string>> = {
	Append: 'Rows added',
	Delete: 'Rows deleted',
	Update: 'Rows updated',
	CreateIndex: 'Index built',
	Merge: 'Columns added',
	Project: 'Columns dropped or renamed',
	DataReplacement: 'Values replaced',
	Rewrite: 'Files compacted',
	Restore: 'Older version restored',
	UpdateConfig: 'Settings changed',
};

/** What wrote the version: the first is the table's making, whatever Lance calls it; one Lance names none for is said by
 *  what became of its rows. */
export function doneText(entry: Pick<HistoryVersion, 'version' | 'operation' | 'gained'>): string {
	if (entry.version === 1) return 'Table created';
	if (entry.operation === 'Overwrite') return 'All rows replaced';
	if (entry.operation !== null) return DONE[entry.operation] ?? entry.operation;
	return entry.gained === null || entry.gained === 0 ? 'Written' : 'Rows changed';
}

/** The rows the version holds, and how many more or fewer than the one before it. */
export function rowsText(entry: Pick<HistoryVersion, 'rows' | 'gained'>): string {
	const rows = counted(entry.rows, 'row');
	if (entry.gained === null || entry.gained === 0) return rows;
	const by = Math.abs(entry.gained).toLocaleString();
	return `${rows}, ${by} ${entry.gained > 0 ? 'more' : 'fewer'}`;
}
