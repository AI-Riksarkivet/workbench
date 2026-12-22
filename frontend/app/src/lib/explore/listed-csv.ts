/**
 * The hits, rows or documents Results lists, as a CSV file (`#lib/csv.ts`): the columns of its table, each value as the
 * table writes it, a number the dataset holds as a number, and a value the row lacks as an empty field. Pure.
 */
import type { Row } from '@workbench/explorer-api';
import { csvOf, type CsvField } from '#lib/csv.ts';

/** One column of the file: its head, its text of a row, and the row's field it shows as it is, where it shows one. */
export interface ListedColumn {
	label: string;
	field?: string | undefined;
	text: (row: Row) => string;
}

export function listedCsv(rows: readonly Row[], columns: readonly ListedColumn[]): string {
	const field = (row: Row, column: ListedColumn): CsvField => {
		const text = column.text(row);
		if (column.field === undefined) return text === '' ? null : text;
		const held = row[column.field];
		if (held === null || held === undefined) return null;
		const isNumber = typeof held === 'number' || typeof held === 'bigint';
		return isNumber && /^-?\d/.test(text) ? { number: text } : text;
	};
	return csvOf(
		columns.map((column) => column.label),
		rows.map((row) => columns.map((column) => field(row, column))),
	);
}
