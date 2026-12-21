import { describe, expect, it } from 'vitest';
import { describedAs, newerTables, newerText, tablesText } from './status.ts';

// The wordings the browser suite reads on one dataset of each kind; the branches it does not reach are held here.
describe('what the status bar says of a dataset', () => {
	it.each([
		['file', 'Described by the deployment'],
		['stamp', 'Described by its pipeline'],
		['person', 'Described by a person'],
	] as const)('names who described it (%s)', (by, text) => {
		expect(describedAs({ stamped: true, declared_by: by, problem: null })).toEqual({
			text,
			plain: false,
		});
	});

	it('says a plain table whose description could not be used is one, and why in short', () => {
		expect(describedAs({ stamped: false, declared_by: null, problem: 'no such column' })).toEqual({
			text: 'Plain table: its description could not be used',
			plain: true,
		});
	});

	it('says a plain table whose person’s description names a table gone is one whose description could not be used', () => {
		expect(describedAs({ stamped: false, declared_by: null, problem: null }, true)).toEqual({
			text: 'Plain table: its description could not be used',
			plain: true,
		});
	});

	it('says a plain table nothing describes is one', () => {
		expect(describedAs({ stamped: false, declared_by: null, problem: null })).toEqual({
			text: 'Plain table: not described',
			plain: true,
		});
	});

	it('says a plain table’s versions are pinned, and counts a described dataset’s tables alone', () => {
		const one = { t: { version: 1 } };
		const two = { a: { version: 1 }, b: { version: 2 } };
		expect(tablesText({ stamped: false, tables: one } as never)).toBe('1 table, version pinned');
		expect(tablesText({ stamped: false, tables: two } as never)).toBe('2 tables, versions pinned');
		expect(tablesText({ stamped: true, tables: two } as never)).toBe('2 tables');
	});
});

describe('which tables have a newer version than the page reads', () => {
	it('lists each table the dataset now holds a newer version of, by name, and no other', () => {
		const read = { chunks: { version: 3 }, documents: { version: 2 }, topics: { version: 5 } };
		const latest = { documents: { version: 4 }, chunks: { version: 3 }, topics: { version: 5 } };
		expect(newerTables(read, latest)).toEqual([{ table: 'documents', read: 2, latest: 4 }]);
	});

	it('says nothing of a table the check did not reach', () => {
		expect(newerTables({ chunks: { version: 3 } }, {})).toEqual([]);
	});

	it('names one newer table, and counts several', () => {
		const one = [{ table: 'chunks', read: 3, latest: 4 }];
		expect(newerText(one)).toBe('A newer version of chunks exists');
		expect(newerText([...one, { table: 'pages', read: 1, latest: 2 }])).toBe(
			'Newer versions of 2 tables exist',
		);
	});
});
