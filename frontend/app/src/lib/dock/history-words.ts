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
	// Lance names a cast as it names an added column, and a column let hold nulls as one dropped or renamed.
	Merge: 'Columns added or changed',
	Project: 'Columns dropped, renamed or changed',
	CreateIndex: 'Indexes changed',
	Clone: 'Copied from another table',
	DataReplacement: 'Values replaced',
	Rewrite: 'Files compacted',
	Restore: 'Older version restored',
	UpdateConfig: 'Settings changed',
};

const INDEXES: Readonly<Record<NonNullable<HistoryVersion['indexes']>, string>> = {
	built: 'Index built',
	dropped: 'Index dropped',
	renewed: 'Index brought up to date',
};

/** An update, and a merge, which Lance names alike and which may add or delete rows too: what the row count shows. */
function updated(gained: number | null): string {
	if (gained === null || gained === 0) return 'Rows changed';
	return gained > 0 ? 'Rows added or changed' : 'Rows changed or deleted';
}

/** What wrote the version: the first is the table's making, whatever Lance calls it; one Lance names none for is said by
 *  what became of its rows. */
export function doneText(
	entry: Pick<HistoryVersion, 'version' | 'operation' | 'indexes' | 'gained'>,
): string {
	if (entry.version === 1) return 'Table created';
	if (entry.operation === 'Overwrite') return 'All rows replaced';
	if (entry.operation === 'Update') return updated(entry.gained);
	if (entry.indexes !== null) return INDEXES[entry.indexes];
	if (entry.operation !== null) return DONE[entry.operation] ?? entry.operation;
	return entry.gained === null || entry.gained === 0 ? 'Written' : 'Rows changed';
}

/** The versions listed nothing is known of, their files damaged, or a newer Lance's. */
export function unreadableText(versions: readonly number[]): string {
	return versions.length === 1
		? `Version ${versions[0]} cannot be read: its file is damaged, or a newer Lance wrote it.`
		: `Versions ${versions.join(', ')} cannot be read: their files are damaged, or a newer Lance wrote them.`;
}

/** The rows the version holds, and how many more or fewer than the one before it. */
export function rowsText(entry: Pick<HistoryVersion, 'rows' | 'gained'>): string {
	const rows = counted(entry.rows, 'row');
	if (entry.gained === null || entry.gained === 0) return rows;
	const by = Math.abs(entry.gained).toLocaleString();
	return `${rows}, ${by} ${entry.gained > 0 ? 'more' : 'fewer'}`;
}
