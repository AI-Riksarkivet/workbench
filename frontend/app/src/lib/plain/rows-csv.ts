/**
 * The page of rows a plain table lists, as a CSV file (`#lib/csv.ts`): the columns shown, each cell as the table writes
 * it (`cellText`: a cut text cut, a vector as its dimension, a blob as its size), a number as a number, and beside a
 * search's or a ranking's rows their score or distance. Pure.
 */
import { cellValue } from '@workbench/explorer-api';
import type { ColumnView, PlainPage } from '#lib/api/datasets.api.ts';
import { csvName, csvOf, type CsvField } from '#lib/csv.ts';
import { cellText, numeric, PAGE_CHARS } from './cells.ts';

export interface Listed {
	dataset: string;
	/** The positions of the page's first and last row, from 1. */
	from: number;
	to: number;
	/** What the rows are ranked as, heading their scores; null for rows in the table's order or sorted. */
	ranked: 'Score' | 'Distance' | null;
}

export function rowsCsv(
	page: PlainPage,
	columns: readonly ColumnView[],
	{ dataset, from, to, ranked }: Listed,
): { name: string; text: string } {
	const vectors = columns.map((column) => page.rows.column(column.name));
	const field = (at: number, row: number): CsvField => {
		const column = columns[at]!;
		const unread = page.unread.has(column.name);
		const value = cellValue(vectors[at], row);
		if (!unread && (value === null || value === undefined)) return null;
		const text = cellText(column, value, PAGE_CHARS, unread);
		// A NaN and an infinity are words, not digits.
		return numeric(column.kind) && /^-?\d/.test(text) ? { number: text } : text;
	};
	const records = Array.from({ length: page.rows.length }, (_, row) => [
		...(ranked === null ? [] : [{ number: String(page.scores?.[row] ?? '') }]),
		...columns.map((_column, at) => field(at, row)),
	]);
	return {
		name: csvName(dataset, page.table, `v${page.version}`, `rows ${from}-${to}`),
		text: csvOf([...(ranked === null ? [] : [ranked]), ...columns.map((c) => c.name)], records),
	};
}
