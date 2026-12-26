import { describe, expect, it } from 'vitest';
import { asOfText, goneText, newerTables, newerText, tablesText, undescribed } from './status.ts';

// The wordings the browser suite reads on one dataset of each kind; the branches it does not reach are held here.
describe('what the status bar says of a dataset', () => {
	const described = { stamped: true, problem: null, left_out: {}, as_of: null };
	const plain = { ...described, stamped: false };
	const lost = { 'search.body': 'the body text, the column text, is not in pages' };

	it('says nothing of a described one', () => {
		expect(undescribed(described)).toBeNull();
	});

	it('says one nothing describes is not described yet, and offers to describe it', () => {
		expect(undescribed(plain)).toEqual({
			text: 'This dataset is not described yet',
			act: 'Describe',
			unused: false,
		});
	});

	it('says a description that names what is gone, whole or in part, could not be used, and offers to describe it again', () => {
		const unused = {
			text: 'This dataset’s description could not be used',
			act: 'Describe again',
			unused: true,
		};
		expect(undescribed({ ...plain, problem: 'no such column' })).toEqual(unused);
		expect(undescribed(plain, true)).toEqual(unused);
		expect(undescribed({ ...described, left_out: lost })).toEqual({
			...unused,
			text: 'Part of this dataset’s description could not be used',
		});
	});

	it('says of a page read as of an older version that the description did not fit then, which describing again changes nothing of', () => {
		const as_of = {
			table: 'pages',
			version: 1,
			committed_at: '2026-12-12T09:05:00Z',
			tag: null,
			unmatched: {},
		};
		const then = { act: null, unused: false };
		expect([
			undescribed({ ...plain, as_of, problem: 'no such column' }),
			undescribed({ ...described, as_of, left_out: lost }),
		]).toEqual([
			{ ...then, text: 'This dataset’s description did not fit its tables then' },
			{ ...then, text: 'Part of this dataset’s description did not fit its tables then' },
		]);
	});

	it('says how many tables it holds and when the newest of what the page reads was written', () => {
		// In the reader's own time zone, as every time the app shows.
		const at = (minute: number) => ({
			version: 1,
			committed_at: new Date(2026, 11, 12, 9, minute).toISOString(),
		});
		const tables = { a: at(5), b: at(40), c: at(7) };
		expect(tablesText({ tables })).toBe('3 tables, last written 12 December 2026, 09:40');
		expect(tablesText({ tables: { a: at(5) } })).toBe(
			'1 table, last written 12 December 2026, 09:05',
		);
		// Read as of an older version, the bar says the moment beside it.
		const as_of = {
			table: 'a',
			version: 1,
			committed_at: at(5).committed_at,
			tag: null,
			unmatched: {},
		};
		expect(tablesText({ tables, as_of })).toBe('3 tables');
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
		expect(goneText({ table: 'chunks', version: 15, unreadable: true })).toBe(
			'Version 15 of chunks cannot be read',
		);
		expect(goneText({ table: 'chunks', version: null })).toBe('chunks is newer than this page');
		expect(goneText({ table: 'chunks', version: null, tag: 'reviewed' })).toBe(
			'chunks has no tag “reviewed” any more',
		);
		expect(goneText({ table: 'chunks', version: null, tag: 'tried', branch: 'trial' })).toBe(
			'The tag “tried” of chunks is on its branch “trial”, which is not shown here',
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
