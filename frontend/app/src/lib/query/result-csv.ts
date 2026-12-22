/** The page of a query's answer shown, as a CSV file (`#lib/csv.ts`): each value as the table writes it, a text whole and a
 *  number as a number. Pure. */
import { cellValue } from '@workbench/explorer-api';
import type { QueryPage } from '#lib/api/query.api.ts';
import { csvName, csvOf, type CsvField } from '#lib/csv.ts';
import { cellText, numeric } from '#lib/plain/cells.ts';

export function resultCsv(page: QueryPage, dataset: string): { name: string; text: string } {
	const vectors = page.columns.map((_column, i) => page.rows.table.getChildAt(i));
	const records = Array.from({ length: page.rows.length }, (_, row) =>
		page.columns.map((column, i): CsvField => {
			const value = cellValue(vectors[i], row);
			if (value === null || value === undefined) return null;
			const text = cellText(column, value, Number.POSITIVE_INFINITY);
			// A NaN and an infinity are words, not digits.
			return numeric(column.kind) && /^-?\d/.test(text) ? { number: text } : text;
		}),
	);
	const range = `rows ${page.offset + 1}-${page.offset + page.rows.length}`;
	return {
		name: csvName(dataset, 'query', range),
		text: csvOf(
			page.columns.map((column) => column.name),
			records,
		),
	};
}
