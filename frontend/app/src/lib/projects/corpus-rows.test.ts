/**
 * Joining a corpus row onto a queue row (#60).
 *
 * The fetch is not the dangerous part — the ASSOCIATION is. Rows come back unordered and possibly
 * short, and matching one to the wrong task puts one item's date on another item's row, silently,
 * looking exactly like data. These pin the association, not the transport.
 */

import { describe, expect, it } from 'vitest';

import { indexRows, keyString, rowFor, rowKeyFor, rowsAsked } from './corpus-rows.ts';

const task = (keys: string[], where = 'lake~acme', table = 'pages') => ({
	source: { keys, where, table },
});
const PAGES = { dataset: 'lake~acme', table: 'pages' };
const KEY_FIELDS = ['doc_id', 'speech_id', 'chunk_id'];

describe('turning a task key-path into the viewer address', () => {
	it('splits the doc key from the rest, each part the text the task was sent with', () => {
		// The second is past what a number holds: read as one, it would name its neighbour's row.
		expect(rowKeyFor(['vol-1/3/9007199254740993'])).toEqual({
			doc_id: 'vol-1',
			keys: ['3', '9007199254740993'],
		});
	});

	it('decodes each part, as the explorer percent-encodes them', () => {
		expect(rowKeyFor(['vol%2F1/reel%20a'])).toEqual({ doc_id: 'vol/1', keys: ['reel a'] });
	});

	it('refuses an empty key-path', () => {
		expect(rowKeyFor([])).toBeNull();
	});

	it('accepts a doc key with no rest (a document-level corpus)', () => {
		expect(rowKeyFor(['vol-1'])).toEqual({ doc_id: 'vol-1', keys: [] });
	});
});

describe('the keys a PAGE asks for', () => {
	it('asks once for a row two consensus replicas share', () => {
		// N replicas of one item carry the SAME key-path. Fetching per task would ask the viewer for
		// the same row N times on every page turn.
		const [read] = rowsAsked([task(['a/1']), task(['a/1']), task(['b/2'])]);

		expect(read!.keys).toHaveLength(2);
	});

	it('skips a task whose key-path cannot be addressed, without dropping the rest', () => {
		const [read] = rowsAsked([task(['a/1']), task([]), task(['c/3'])]);

		expect(read!.keys).toEqual([
			{ doc_id: 'a', keys: ['1'] },
			{ doc_id: 'c', keys: ['3'] },
		]);
	});

	it('asks each table the items record for its own, which another names a row by the same key in', () => {
		const reads = rowsAsked([
			task(['a/1']),
			task(['a/1'], 'lake~acme', 'replies'),
			task(['b/2']),
			task(['a/1'], 'lake~other'),
		]);

		expect(reads.map(({ dataset, table, keys }) => [dataset, table, keys.length])).toEqual([
			['lake~acme', 'pages', 2],
			['lake~acme', 'replies', 1],
			['lake~other', 'pages', 1],
		]);
	});
});

describe('associating returned rows back to tasks', () => {
	it('matches by the row OWN key fields, not by return order', () => {
		// The endpoint documents that rows come back unordered. Trusting order is the bug this
		// avoids: reversed here, and both tasks must still get their own row.
		const rows = [
			{ doc_id: 'b', speech_id: 2, chunk_id: 0, year: 1912 },
			{ doc_id: 'a', speech_id: 1, chunk_id: 0, year: 1893 },
		];
		const index = indexRows(PAGES, rows, KEY_FIELDS);

		expect(rowFor(task(['a/1/0']), index)?.year).toBe(1893);
		expect(rowFor(task(['b/2/0']), index)?.year).toBe(1912);
		// Another dataset's item of the same key is another item.
		expect(rowFor(task(['a/1/0'], 'lake~other'), index)).toBeNull();
		// So is another table's.
		expect(rowFor(task(['a/1/0'], 'lake~acme', 'replies'), index)).toBeNull();
	});

	it('returns null for a task whose row did NOT come back', () => {
		// A task can legitimately outlive the row it points at (#37 made that a first-class state),
		// and a short response must read as "no corpus columns" rather than as an error.
		const index = indexRows(PAGES, [{ doc_id: 'a', speech_id: 1, chunk_id: 0 }], KEY_FIELDS);

		expect(rowFor(task(['gone/9/9']), index)).toBeNull();
	});

	it('does not index a row missing part of its own key', () => {
		// Half a key cannot address anything; indexing it under a partial string would let it match
		// a DIFFERENT task whose key-path happens to render the same way.
		const index = indexRows(PAGES, [{ doc_id: 'a', speech_id: null, chunk_id: 0 }], KEY_FIELDS);

		expect(index.size).toBe(0);
	});

	it('keeps two rows apart when a doc id contains the separator character', () => {
		// The collision the NUL separator exists to prevent. With '/' these two render identically.
		const a = keyString(['vol/1', '2']);
		const b = keyString(['vol', '1/2']);

		expect(a).not.toBe(b);
	});
});
