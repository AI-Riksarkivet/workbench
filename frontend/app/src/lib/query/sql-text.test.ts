import { describe, expect, it } from 'vitest';
import { examples, linesAround, quoted, selectionOf, type QueryTable } from './sql-text.ts';

const table = (name: string, row_count: number, columns: Record<string, string>): QueryTable => ({
	name,
	row_count,
	columns: Object.entries(columns).map(([column, arrow_type]) => ({
		name: column,
		arrow_type,
		is_blob: arrow_type === 'blob',
	})),
});

describe('quoted', () => {
	it.each([
		['doc_id', 'doc_id'],
		['Title', '"Title"'],
		['page no', '"page no"'],
		['2nd', '"2nd"'],
		['order', '"order"'],
		['a"b', '"a""b"'],
	])('writes %s as SQL takes it', (name, written) => {
		expect(quoted(name)).toBe(written);
	});
});

describe('examples', () => {
	it('starts by counting the rows of the largest table by the column another names, and joins the two', () => {
		const made = examples(
			[
				table('documents', 4, { doc_id: 'string', scan: 'blob', title: 'string' }),
				table('Pages', 100, { page_id: 'string', doc_id: 'string', n: 'int64' }),
			],
			null,
		);

		expect(made.map((example) => example.text)).toEqual([
			'SELECT doc_id, count(*) AS n\nFROM "Pages"\nGROUP BY doc_id\nORDER BY n DESC, doc_id',
			'SELECT b.doc_id, b.title, count(*) AS n\nFROM "Pages" AS a\nJOIN documents AS b ON a.doc_id = b.doc_id\nGROUP BY b.doc_id, b.title\nORDER BY n DESC, b.doc_id',
			'SELECT page_id, doc_id, n\nFROM "Pages"\nLIMIT 100',
			'SELECT count(*) AS n\nFROM "Pages"',
		]);
	});

	it('joins to the table the shared column is named after, else to the smallest, never the one that repeats it most', () => {
		const joined = (names: [string, number][]) =>
			examples(
				names.map(([name, rows]) => table(name, rows, { doc_id: 'string' })),
				null,
			)[1]?.title;

		expect(
			joined([
				['turns', 900],
				['frames', 500],
				['documents', 20],
				['samples', 5],
			]),
		).toBe('turns joined to documents');
		expect(
			joined([
				['turns', 900],
				['frames', 500],
				['samples', 5],
			]),
		).toBe('turns joined to samples');
	});

	it('starts with the rows of the dataset’s items where they name no other table, whatever two others share', () => {
		const made = examples(
			[
				table('letters', 10, { letter: 'string', text: 'string' }),
				table('voyages', 900, { no: 'int64', went: 'string' }),
				table('people', 30, { no: 'int64', name: 'string' }),
			],
			'letters',
		);

		expect(made[0]?.text).toBe('SELECT letter, text\nFROM letters\nLIMIT 100');
	});

	it('lists a table alone by its columns that a query reads and that hold no lists, and makes none of a table of media', () => {
		const alone = table('scans', 9, {
			scan: 'blob',
			'pa`id': 'int64',
			v: 'fixed_size_list<item: float>[4]',
			n: 'int64',
		});

		expect(examples([alone], null)[0]?.text).toBe('SELECT n\nFROM scans\nLIMIT 100');
		expect(examples([table('media', 9, { scan: 'blob' })], null)).toEqual([]);
	});
});

describe('a refusal’s place', () => {
	const sql = 'SELECT a,\n  "🎞" , wrong\nFROM t\nLIMIT 5';
	const at = { line: 2, column: 9, length: 5 };

	it('selects its characters in the editor, a pair of code units counted as one', () => {
		const place = selectionOf(sql, at);
		expect(place && sql.slice(place.start, place.end)).toBe('wrong');
	});

	it('is shown on its line between the line before and the one after', () => {
		expect(linesAround(sql, at)).toEqual([
			{ number: 1, before: 'SELECT a,', marked: null, after: '' },
			{ number: 2, before: '  "🎞" , ', marked: 'wrong', after: '' },
			{ number: 3, before: 'FROM t', marked: null, after: '' },
		]);
	});

	it('on a line the text does not have selects nothing', () => {
		expect(selectionOf(sql, { ...at, line: 9 })).toBeNull();
	});
});
