import { describe, expect, it } from 'vitest';
import type { LoggedRead } from '#lib/api/read-log.svelte.ts';
import type { ReadSummary } from '#lib/api/read-summary.ts';
import { bytesText, lastRead, listReads, readsAsText } from './list.ts';

// The reads of a tab as the Load times panel lists them. What each says of itself is the service's
// (`workbench.lancekit.read_summary`); here is what the page makes of several: one line for a gesture, and a sum only
// where every part is known.

const CHUNKS = { table: 'lake~acme$letters$chunks', version: 7 };

const said = (summary: Partial<ReadSummary> = {}): ReadSummary => ({
	tables: [CHUNKS],
	columns: [],
	cut: [],
	more_tables: 0,
	more_columns: 0,
	ms: 5,
	...summary,
});

let id = 0;
const read = (path: string, started: number, more: Partial<LoggedRead> = {}): LoggedRead => ({
	id: ++id,
	service: 'viewer',
	method: 'GET',
	path,
	query: '',
	dataset: 'lake~acme$letters',
	at: started,
	started,
	state: 'answered',
	ms: 10,
	status: 200,
	from: 'read',
	summary: said(),
	received: 100,
	resent: 0,
	why: null,
	...more,
});

const points = (started: number, chunk: string | null, summary: Partial<ReadSummary>) =>
	read(`/api/atlas/points${chunk === null ? '' : `/${chunk}`}`, started, {
		summary: said(summary),
	});

describe('the reads of one gesture', () => {
	it('are one line: its chunks counted, their rows and bytes summed, its time from the first sent to the last read', () => {
		const [loaded, ...rest] = listReads([
			points(0, null, { asked: 'the points of the map “text”', rows: 2, bytes: 0 }),
			points(12, 'a', { rows: 300, bytes: 4000 }),
			points(13, 'b', { rows: 200, bytes: 2000 }),
		]);

		expect(rest).toEqual([]);
		expect(loaded).toMatchObject({
			door: { name: 'Atlas points', shownIn: 'Atlas' },
			asked: 'The points of the map “text”',
			rows: 500,
			bytes: 6000,
			ms: 23,
			tables: [CHUNKS],
		});
	});

	it('are two lines when the reader comes back later, and their bytes are not known where one part’s are not', () => {
		const [later, first] = listReads([
			points(0, 'a', { rows: 300, bytes: 4000 }),
			points(5, 'b', { rows: 200 }),
			points(5000, 'c', { rows: 1, bytes: 9 }),
		]);

		expect([first?.rows, first?.bytes]).toEqual([500, null]);
		expect([later?.rows, later?.bytes]).toEqual([1, 9]);
	});
});

describe('where an answer came from', () => {
	it('is the pod’s kept answers or the browser’s copy only where no part of it was read, with what reading it had cost', () => {
		const kept = said({ bytes: 0, kept: { ms: 640, bytes: 9000 } });
		const [browser, pod] = listReads([
			read('/api/search', 0, { from: 'kept', summary: kept }),
			read('/api/documents', 9000, { from: 'browser', summary: said({ bytes: 420, ms: 6 }) }),
		]);

		expect([pod?.from, pod?.original]).toEqual(['kept', { ms: 640, bytes: 9000 }]);
		expect([browser?.from, browser?.original]).toEqual(['browser', { ms: 6, bytes: 420 }]);
	});
});

it('the status bar’s last read is the latest that ended, never one the page asks on its own', () => {
	const items = listReads([
		read('/api/search', 0),
		read('/api/datasets/lake~acme%24letters/versions', 5000),
		read('/api/graph/subgraph', 6000, { state: 'running', ms: null, summary: null }),
	]);

	expect(items.map((item) => item.door.name)).toEqual([
		'Graph',
		'Check for newer versions',
		'Search',
	]);
	expect(lastRead(items)?.door.name).toBe('Search');
});

it('copied as text, a line says what the list does, and why one has no answer', () => {
	const text = readsAsText(
		listReads([
			read('/api/datasets/x~/tables/survey/rows', 0, {
				summary: said({
					asked: 'year is at least 1890, rows 1 to 50',
					rows: 50,
					bytes: 14_300,
					cut: [{ bound: 'count of a filter’s rows', value: '128 MiB on disk' }],
				}),
			}),
			read('/api/search', 5000, {
				state: 'failed',
				status: 503,
				summary: null,
				why: 'busy',
				resent: 3,
			}),
			read('/api/datasets/x~/query', 9000, { state: 'stopped', summary: null, why: 'Cancelled' }),
		]),
		() => '14:25:03',
	);

	expect(text.split('\n')).toEqual([
		'14:25:03  Query  10 ms  cancelled',
		'14:25:03  Search  10 ms  failed: Busy',
		'    sent again 3 times, the time the whole wait',
		'14:25:03  Rows of survey  10 ms  50 rows  fetched 14 KB',
		'    Year is at least 1890, rows 1 to 50',
		'    lake~acme$letters$chunks v7',
		'    cut: count of a filter’s rows, 128 MiB on disk',
	]);
});

it.each([
	[0, '0 bytes'],
	[1, '1 byte'],
	[999, '999 bytes'],
	[14_272, '14 KB'],
	[1_998_624, '1.9 MB'],
])('%d bytes read as %s', (bytes, words) => expect(bytesText(bytes)).toBe(words));
