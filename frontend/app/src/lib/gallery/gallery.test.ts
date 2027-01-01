import { describe, expect, it } from 'vitest';
import type { DatasetSummary, OpenedSummary, SourceListing } from '#lib/api/datasets.api.ts';
import { datasetName, toldApart } from '#lib/dataset-label.ts';
import { EVERYTHING, kindCounts, readGalleryQuery, shelves, writeGalleryQuery } from './gallery.ts';

type Facts = NonNullable<OpenedSummary['facts']>;

const facts = (rows: Record<string, number>, over: Partial<Facts> = {}): Facts => ({
	stamped: false,
	tables: Object.fromEntries(
		Object.entries(rows).map(([name, row_count]) => [
			name,
			{ row_count, version: 1, n_columns: 2 },
		]),
	),
	capabilities: [],
	problem: null,
	unreadable: {},
	published_labels: false,
	shown: null,
	...over,
});
const described = (kind: 'image' | 'audio', rows: number): Facts =>
	facts({ documents: rows }, { stamped: true, shown: { kind, pictures_by: null, atlas: false } });

const dataset = (id: string, tables: string[]): DatasetSummary => ({
	id,
	source: id.split('~')[0] ?? '',
	tables,
	read_only: null,
	facts: null,
	unopenable: null,
});
const source = (name: string, title: string, datasets: DatasetSummary[]): SourceListing => ({
	name,
	kind: 'namespace',
	title,
	datasets,
	unlisted: [],
	truncated: false,
	unanswered: null,
});

const SOURCES = [
	source('lake', 'The lakehouse', [
		dataset('lake~acme$corpus', ['documents']),
		dataset('lake~acme$field_notes', ['notes']),
		dataset('lake~acme$interviews', ['documents']),
	]),
	source('scans', 'Scans', [dataset('scans~', ['plates'])]),
];
const FACTS: Record<string, Facts> = {
	'lake~acme$corpus': described('image', 40),
	'lake~acme$field_notes': facts({ notes: 9000 }),
	'lake~acme$interviews': described('audio', 7),
};
const opened = (id: string): Facts | null => FACTS[id] ?? null;
const ids = (query: Partial<typeof EVERYTHING>) =>
	shelves(SOURCES, opened, { ...EVERYTHING, ...query }).map((s) => [
		s.source.name,
		s.datasets.map((d) => d.id),
	]);

describe('a dataset’s one name', () => {
	it.each([
		['workbench-demo$demo$corpus', 'Corpus'],
		['lake~acme$field_notes', 'Field notes'],
		['lake~acme$1890-letters', '1890 letters'],
		// A source's root is called by its source.
		['scans~', 'Scans'],
	])('%s reads %s', (id, name) => {
		expect(datasetName(id)).toBe(name);
	});
});

describe('datasets of one name', () => {
	const apart = (...ids: string[]) =>
		Object.fromEntries(toldApart(ids.map((id) => ({ id, name: datasetName(id) }))));

	it('are told apart by the namespace above, and one of a name of its own says nothing more', () => {
		expect(
			apart(
				'lake~acme$workbench_demo$corpus',
				'lake~workbench-demo$demo$corpus',
				'lake~acme$films',
			),
		).toEqual({
			'lake~acme$workbench_demo$corpus': 'Workbench demo',
			'lake~workbench-demo$demo$corpus': 'Demo',
		});
	});

	it('are told apart by as much of the way above as differs, up to the source', () => {
		expect(apart('lake~workbench-demo$demo$corpus', 'demo~corpus', 'lake~old$demo$corpus')).toEqual(
			{
				'lake~workbench-demo$demo$corpus': 'Workbench demo / Demo',
				'lake~old$demo$corpus': 'Old / Demo',
				'demo~corpus': 'Demo',
			},
		);
		// A source and its namespace of one name say it once.
		expect(apart('lake~workbench-demo$demo$corpus', 'demo~demo$corpus')).toEqual({
			'lake~workbench-demo$demo$corpus': 'Workbench demo / Demo',
			'demo~demo$corpus': 'Demo',
		});
	});
});

describe('the gallery', () => {
	it('shows every dataset by name under its source when nothing is asked', () => {
		expect(ids({})).toEqual([
			['lake', ['lake~acme$corpus', 'lake~acme$field_notes', 'lake~acme$interviews']],
			['scans', ['scans~']],
		]);
	});

	it('finds by every word asked, in a dataset’s name, its id, its source’s title or its tables', () => {
		expect(ids({ q: 'field NOTES' })).toEqual([['lake', ['lake~acme$field_notes']]]);
		expect(ids({ q: 'acme$int' })).toEqual([['lake', ['lake~acme$interviews']]]);
		expect(ids({ q: 'plates' })).toEqual([['scans', ['scans~']]]);
		expect(ids({ q: 'lakehouse corpus' })).toEqual([['lake', ['lake~acme$corpus']]]);
		expect(ids({ q: 'nowhere' })).toEqual([]);
	});

	it('keeps one kind, leaving out a dataset not read yet, whose kind nobody knows', () => {
		expect(ids({ kind: 'image' })).toEqual([['lake', ['lake~acme$corpus']]]);
		expect(ids({ kind: 'table' })).toEqual([['lake', ['lake~acme$field_notes']]]);
		expect(kindCounts(SOURCES, opened)).toEqual({ image: 1, audio: 1, table: 1 });
	});

	it('keeps one source, and orders by rows with the largest first and the unread last', () => {
		expect(ids({ source: 'scans' })).toEqual([['scans', ['scans~']]]);
		expect(ids({ sort: 'rows' })[0]).toEqual([
			'lake',
			['lake~acme$field_notes', 'lake~acme$corpus', 'lake~acme$interviews'],
		]);
	});
});

describe('the gallery’s address', () => {
	it('holds what was asked and leaves the reader’s project where it is', () => {
		const asked = { q: 'letters', kind: 'image', source: 'lake', sort: 'rows' } as const;
		const written = writeGalleryQuery(asked, new URLSearchParams('project=acme'));
		expect(written.toString()).toBe('project=acme&q=letters&kind=image&source=lake&sort=rows');
		expect(readGalleryQuery(written)).toEqual(asked);
		expect(writeGalleryQuery(EVERYTHING, written).toString()).toBe('project=acme');
	});

	it('reads a kind or an order it does not know as none', () => {
		expect(readGalleryQuery(new URLSearchParams('kind=smell&sort=luck'))).toEqual(EVERYTHING);
	});
});
