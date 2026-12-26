import { describe, expect, it } from 'vitest';
import { doneText, rowsText } from './history-words.ts';

describe('what a version did', () => {
	const said = (
		version: number,
		operation: string | null,
		gained: number | null = 0,
		indexes: 'built' | 'dropped' | 'renewed' | null = null,
	): string => doneText({ version, operation, gained, indexes });

	it('says Lance’s operation in words, one it has no words for by its own name', () => {
		expect([said(2, 'Append'), said(2, 'Overwrite'), said(2, 'Sweep')]).toEqual([
			'Rows added',
			'All rows replaced',
			'Sweep',
		]);
	});

	it('tells apart what Lance names alike, by the indexes changed and by the rows gained', () => {
		expect([
			said(2, 'CreateIndex', 0, 'built'),
			said(3, 'CreateIndex', 0, 'renewed'),
			said(4, 'CreateIndex', 0, 'dropped'),
			said(5, 'Update', 0),
			said(6, 'Update', 4),
			said(7, 'Update', -4),
		]).toEqual([
			'Index built',
			'Index brought up to date',
			'Index dropped',
			'Rows changed',
			'Rows added or changed',
			'Rows changed or deleted',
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
