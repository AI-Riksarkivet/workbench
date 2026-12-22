import { describe, expect, it } from 'vitest';
import { doneText, rowsText } from './history-words.ts';

describe('what a version did', () => {
	const said = (version: number, operation: string | null, gained: number | null = 0): string =>
		doneText({ version, operation, gained });

	it('says Lance’s operation in words, one it has no words for by its own name', () => {
		expect([said(2, 'Append'), said(2, 'Overwrite'), said(2, 'Clone')]).toEqual([
			'Rows added',
			'All rows replaced',
			'Clone',
		]);
	});

	it('calls the first version the table’s making, which Lance names an overwrite', () => {
		expect(said(1, 'Overwrite', null)).toBe('Table created');
	});

	it('claims no more than the rows show where no operation is named', () => {
		expect([said(3, null, 0), said(3, null, -2)]).toEqual(['Written', 'Rows changed']);
	});
});

describe('a version’s rows', () => {
	it('says how many more or fewer than the version before it, and nothing where that is not known', () => {
		expect([
			rowsText({ rows: 1200, gained: 200 }),
			rowsText({ rows: 1, gained: -3 }),
			rowsText({ rows: 5, gained: null }),
		]).toEqual(['1,200 rows, 200 more', '1 row, 3 fewer', '5 rows']);
	});
});
