/**
 * The text of a query as the panel handles it: a name written so that SQL takes it, the statements a dataset's own
 * tables suggest, and the place a refusal points at, as a selection of the editor and as the lines around it. Pure.
 */
import type { QueryPlace } from '#lib/api/query.api.ts';

/** The columns of a table as its facts name them. */
export interface QueryColumn {
	name: string;
	arrow_type: string;
	is_blob?: boolean | undefined;
}

export interface QueryTable {
	name: string;
	row_count: number;
	columns: readonly QueryColumn[];
}

/** Words SQL reads as its own where a name is expected, of those a column is likely to be called. */
const RESERVED = new Set(
	'all and as asc between by case cast create cross date desc distinct drop else end exists false from full group having in inner insert interval into is join left like limit not null offset on or order outer right select set table then time timestamp to true union unique update user using values when where with'.split(
		' ',
	),
);

/** `name` as a statement writes it: in double quotes where SQL would fold its case, break it or read it as a word. */
export function quoted(name: string): string {
	return /^[a-z_][a-z0-9_]*$/.test(name) && !RESERVED.has(name)
		? name
		: `"${name.replaceAll('"', '""')}"`;
}

/** Why no query reads the column, in either language; null where one does. Lance reads none whose name holds a backtick
 *  (pylance 15.0.0). */
export function unread({ name, is_blob }: Pick<QueryColumn, 'name' | 'is_blob'>): string | null {
	if (is_blob === true) return 'holds media, which a query does not read';
	return name.includes('`') ? 'has a backtick in its name, which a query does not read' : null;
}

/** Whether a query may answer the column. */
export const answerable = (column: QueryColumn): boolean => unread(column) === null;

/** A query offered ready made. */
export interface Example {
	title: string;
	/** What it shows, where its title does not say it. */
	about?: string;
	text: string;
}

/** The most columns an example names. */
const SHOWN_COLUMNS = 5;

const isKey = (column: QueryColumn): boolean =>
	answerable(column) && /^(large_)?string$|^string_view$|^u?int\d+$/.test(column.arrow_type);

/**
 * The first column `of` has in common with another of `tables`, of one type, and the table it is most likely the key of:
 * the one named after it (`doc_id`, `documents`), else the smallest. A key both tables repeat would pair their rows many
 * times over.
 */
function sharedKey(
	of: QueryTable,
	tables: readonly QueryTable[],
): { to: QueryTable; key: QueryColumn } | null {
	for (const key of of.columns.filter(isKey)) {
		const stem = key.name.replace(/_?id$/i, '').toLowerCase();
		const named = (table: QueryTable): number =>
			stem !== '' && table.name.toLowerCase().startsWith(stem) ? 0 : 1;
		const [to] = tables
			.filter(
				(table) =>
					table !== of &&
					table.row_count <= of.row_count &&
					table.columns.some((c) => c.name === key.name && c.arrow_type === key.arrow_type),
			)
			.sort((a, b) => named(a) - named(b) || a.row_count - b.row_count);
		if (to !== undefined) return { to, key };
	}
	return null;
}

/**
 * Statements made of `tables`' own names, each of which runs as it stands: the first is what the editor starts with.
 * They are about the table of the dataset's items, `items`, where its description names one, else about the largest.
 * Rows are counted by a column another table names too, where there is one, and the two joined on it; a table alone is
 * listed, and counted.
 */
export function examples(tables: readonly QueryTable[], items: string | null): Example[] {
	const others = (table: QueryTable): number => (table.name === items ? 0 : 1);
	const sorted = tables
		.filter((table) => table.columns.some(answerable))
		.sort(
			(a, b) => others(a) - others(b) || b.row_count - a.row_count || (a.name < b.name ? -1 : 1),
		);
	const main = sorted[0];
	if (main === undefined) return [];
	const from = quoted(main.name);
	const listed = main.columns
		.filter((c) => answerable(c) && !/list|struct|map|binary/.test(c.arrow_type))
		.slice(0, SHOWN_COLUMNS)
		.map((c) => quoted(c.name));
	const out: Example[] = [];
	const shared = sharedKey(main, sorted);
	if (shared !== null) {
		const { to, key } = shared;
		const by = quoted(key.name);
		out.push({
			title: `How many rows of ${main.name} each ${key.name} has`,
			text: `SELECT ${by}, count(*) AS n\nFROM ${from}\nGROUP BY ${by}\nORDER BY n DESC, ${by}`,
		});
		const told = to.columns.find((c) => c.name !== key.name && /string/.test(c.arrow_type));
		const beside = told !== undefined && answerable(told) ? `b.${quoted(told.name)}` : null;
		const each = [`b.${by}`, ...(beside === null ? [] : [beside])].join(', ');
		out.push({
			title: `${main.name} joined to ${to.name}`,
			text: `SELECT ${each}, count(*) AS n\nFROM ${from} AS a\nJOIN ${quoted(to.name)} AS b ON a.${by} = b.${by}\nGROUP BY ${each}\nORDER BY n DESC, b.${by}`,
		});
	}
	out.push({
		title: `Rows of ${main.name}`,
		text: `SELECT ${listed.length > 0 ? listed.join(', ') : '*'}\nFROM ${from}\nLIMIT 100`,
	});
	out.push({ title: `Count ${main.name}`, text: `SELECT count(*) AS n\nFROM ${from}` });
	return out;
}

/** `at` as a selection of `sql`, by the places a text field counts; null where the text has no such place. */
export function selectionOf(sql: string, at: QueryPlace): { start: number; end: number } | null {
	const lines = sql.split('\n');
	const line = lines[at.line - 1];
	if (line === undefined) return null;
	const before = lines.slice(0, at.line - 1).reduce((sum, text) => sum + text.length + 1, 0);
	// A place counts characters, and a text field the halves of a pair.
	const characters = Array.from(line);
	const width = (text: readonly string[]): number => text.join('').length;
	const start = before + width(characters.slice(0, at.column - 1));
	return { start, end: start + width(characters.slice(at.column - 1, at.column - 1 + at.length)) };
}

/** One line of a statement around a place, `marked` the part it points at (empty at the end of a line). */
export interface PlacedLine {
	number: number;
	before: string;
	marked: string | null;
	after: string;
}

/** The line `at` stands on, with the one before and the one after it. */
export function linesAround(sql: string, at: QueryPlace): PlacedLine[] {
	return sql
		.split('\n')
		.map((text, i): PlacedLine => {
			if (i !== at.line - 1) return { number: i + 1, before: text, marked: null, after: '' };
			const characters = Array.from(text);
			const [from, to] = [at.column - 1, at.column - 1 + at.length];
			return {
				number: i + 1,
				before: characters.slice(0, from).join(''),
				marked: characters.slice(from, to).join(''),
				after: characters.slice(to).join(''),
			};
		})
		.slice(Math.max(0, at.line - 2), at.line + 1);
}
