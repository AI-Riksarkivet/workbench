import { describe, expect, it } from 'vitest';
import { asOfText, describedAs, goneText, newerTables, newerText, tablesText } from './status.ts';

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

	it('says the versions are pinned, one table or several, described or plain', () => {
		const one = { t: { version: 1 } };
		const two = { a: { version: 1 }, b: { version: 2 } };
		expect(tablesText({ tables: one })).toBe('1 table, version pinned');
		expect(tablesText({ tables: two })).toBe('2 tables, versions pinned');
	});
});

describe('which tables have a newer version than the page reads', () => {
	const at = (version: number, minute = version) => ({
		version,
		committed_at: `2026-12-21T09:${String(minute).padStart(2, '0')}:00.000001Z`,
	});

	it('lists each table the dataset now holds a newer version of, by name, and no other', () => {
		const read = { chunks: at(3), documents: at(2), topics: at(5) };
		const latest = { documents: at(4), chunks: at(3), topics: at(5) };
		expect(newerTables(read, latest)).toEqual([
			{ table: 'documents', read: 2, latest: 4, remade: false },
		]);
	});

	it('lists a table made again under its name, though it counts no more versions than the one read', () => {
		const read = { chunks: at(3), documents: at(2), topics: at(5) };
		const latest = { chunks: at(1, 30), documents: at(2, 30), topics: at(9, 30) };
		expect(newerTables(read, latest)).toEqual([
			{ table: 'chunks', read: 3, latest: 1, remade: true },
			{ table: 'documents', read: 2, latest: 2, remade: true },
			{ table: 'topics', read: 5, latest: 9, remade: false },
		]);
	});

	it('says nothing of a table the check did not reach, nor of an answer older than the page', () => {
		expect(newerTables({ chunks: at(3) }, {})).toEqual([]);
		expect(newerTables({ chunks: at(3) }, { chunks: at(2) })).toEqual([]);
	});

	it('names one newer table, and counts several', () => {
		const one = [{ table: 'chunks', read: 3, latest: 4, remade: false }];
		expect(newerText(one)).toBe('A newer version of chunks exists');
		expect(newerText([{ table: 'chunks', read: 3, latest: 1, remade: true }])).toBe(
			'chunks was made again',
		);
		expect(newerText([...one, { table: 'pages', read: 1, latest: 2, remade: false }])).toBe(
			'Newer versions of 2 tables exist',
		);
	});

	it('names what is gone: the version, or the table the page predates', () => {
		expect(goneText({ table: 'chunks', version: 3 })).toBe('Version 3 of chunks is gone');
		expect(goneText({ table: 'chunks', version: null })).toBe('chunks is newer than this page');
		expect(goneText({ table: 'chunks', version: null, tag: 'reviewed' })).toBe(
			'chunks has no tag “reviewed” any more',
		);
	});
});

describe('a page read as of an older version', () => {
	it('says the moment and the version, and the tag it was named by', () => {
		// In the reader's own time zone, as every time the app shows.
		const at = {
			table: 'chunks',
			version: 3,
			committed_at: new Date(2026, 11, 12, 9, 5).toISOString(),
		};
		expect(asOfText({ ...at, tag: null })).toBe('As of 12 December 2026, 09:05: chunks version 3');
		expect(asOfText({ ...at, tag: 'reviewed' })).toBe(
			'As of 12 December 2026, 09:05: chunks tag “reviewed” (version 3)',
		);
	});
});
