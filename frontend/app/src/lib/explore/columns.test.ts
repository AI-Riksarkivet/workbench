/**
 * A table's columns are keyed for Svelte's keyed `{#each}`, which throws `each_key_duplicate` on two equal keys and
 * takes the whole page down with it. A column for a role the table plays (the thumbnail, the time span, the body)
 * and a column for a field the dataset declares are different columns even when the field is named like the role:
 * the demo films (as `scripts/seed_demo_corpus.py` stamps them) declare a metadata field `duration` and a time
 * binding, whose own column is the duration too.
 */
import type { Hit } from '@workbench/explorer-api';
import { DatasetDescriptorSchema, DatasetView } from '@workbench/explorer-api/descriptor';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { cellText, PAGE_CHARS } from '#lib/plain/cells.ts';

import {
	documentColumns,
	hitColumns,
	numberColumns,
	standingHitColumns,
	standingIn,
	telling,
} from './columns.ts';
import { HitTableView } from './hit-table.svelte.ts';
import { listedCsv } from './listed-csv.ts';

const column = (name: string, arrow_type: string) => ({ name, arrow_type, nullable: true });

const FILMS = new DatasetView(
	v.parse(DatasetDescriptorSchema, {
		id: 'demo~acme$films',
		tables: {
			shots: {
				name: 'shots',
				row_count: 6,
				version: 1,
				columns: [
					column('doc_id', 'string'),
					column('speech_id', 'int64'),
					column('chunk_id', 'int64'),
					column('start', 'double'),
					column('end', 'double'),
					column('text', 'string'),
					column('title', 'string'),
				],
				indexes: [],
			},
			films: {
				name: 'films',
				row_count: 2,
				version: 1,
				columns: [
					column('doc_id', 'string'),
					column('title', 'string'),
					column('duration', 'double'),
					column('mime', 'string'),
				],
				indexes: [],
			},
		},
		declared: {
			identity: { key_fields: ['doc_id', 'speech_id', 'chunk_id'], doc_key: 'doc_id' },
			document: { table: 'films', media_blob: 'video', kind: 'video', mime: 'mime' },
			time: { start: 'start', end: 'end' },
			display: {
				title: ['title'],
				body: 'text',
				metadata: [{ field: 'duration', label: 'Seconds' }],
			},
			search: {
				row_table: 'shots',
				fts: { table: 'shots', column: 'text' },
				filterable: ['doc_id'],
			},
		},
	}),
);

/** The same films with a still declared for each. */
const PICTURED = new DatasetView({
	...FILMS.descriptor,
	declared: {
		...FILMS.descriptor.declared,
		document: { ...FILMS.descriptor.declared.document!, thumbnail: 'still' },
	},
});

const duplicates = (keys: string[]): string[] => keys.filter((k, i) => keys.indexOf(k) !== i);

describe('a dataset whose declared field is named like a role', () => {
	it('keys every column of its documents table apart', () => {
		const cols = documentColumns(FILMS);
		expect(duplicates(cols.map((c) => c.key))).toEqual([]);
		expect(cols.map((c) => c.label)).toEqual(['Title', 'Seconds', 'Duration']);
	});

	it('keys every column of its hits table apart', () => {
		const cols = hitColumns(FILMS);
		expect(duplicates(cols.map((c) => c.key))).toEqual([]);
		expect(cols.map((c) => c.label)).toContain('Seconds');
		expect(cols.map((c) => c.label)).toContain('Length');
	});
});

it('a table has a column of pictures only where the dataset has any to show, beside what each item is called', () => {
	const drawn = (view: DatasetView) => ({
		documents: documentColumns(view).map((c) => c.label),
		hits: hitColumns(view)
			.map((c) => c.label)
			.slice(0, 3),
	});
	expect(drawn(FILMS)).toEqual({
		documents: ['Title', 'Seconds', 'Duration'],
		hits: ['Play', 'Title', 'Text'],
	});
	expect(drawn(PICTURED)).toEqual({
		documents: ['Thumbnail', 'Title', 'Seconds', 'Duration'],
		hits: ['Play', 'Thumb', 'Title'],
	});
});

/** The films with `title` and `metadata` declared in place of their own. */
const called = (title: string[], metadata: { field: string; label: string }[] = []) =>
	new DatasetView({
		...FILMS.descriptor,
		declared: {
			...FILMS.descriptor.declared,
			display: { ...FILMS.descriptor.declared.display, title, metadata },
		},
	});

it('a table of hits shows all but the parts of a key that say nothing of the item, until its reader chooses', () => {
	const standing = (view: DatasetView) => {
		const keys = new Set(standingHitColumns(view));
		return hitColumns(view)
			.filter(({ key }) => keys.has(key))
			.map(({ label }) => label);
	};
	const rest = ['Start', 'End', 'Length'];
	expect(standing(called(['doc_id']))).toEqual(['Play', 'Doc', 'Text', 'Relevance', ...rest]);
	expect(standing(called(['doc_id'], [{ field: 'chunk_id', label: 'part' }]))).toContain('Chunk');
	// With no title named, the key is all an item is called by.
	expect(standing(called([]))).toEqual([
		'Play',
		'Text',
		'Relevance',
		'Doc',
		'Speech',
		'Chunk',
		...rest,
	]);
});

it('a table of documents has a column of what their own table holds, their key where it holds no title', () => {
	const labels = (view: DatasetView) => documentColumns(view).map(({ label }) => label);
	const ofAnItem = { field: 'chunk_id', label: 'Part' };
	expect(labels(called(['text', 'title'], [ofAnItem]))).toEqual(['Title', 'Duration']);
	expect(labels(called(['text'], [ofAnItem]))).toEqual(['Doc', 'Duration']);
	expect(labels(called([]))).toEqual(['Doc', 'Duration']);
});

it('hits nothing ranked have no column of their relevance', () => {
	const said = (hits: Hit[]) => telling(hitColumns(FILMS), hits).map(({ label }) => label);
	expect(said([{ doc_id: 'a' }])).not.toContain('Relevance');
	expect(said([{ doc_id: 'a' }, { doc_id: 'b', _score: 2.5 }])).toEqual(
		hitColumns(FILMS).map(({ label }) => label),
	);
});

it('hits nothing ranked stand in every column that tells of them where only the relevance was chosen', () => {
	const offered = hitColumns(FILMS);
	const shown = offered.filter(({ key }) => key === 'score');
	expect(standingIn({ shown, offered }, [{ doc_id: 'a', _score: 2.5 }])).toEqual(shown);
	expect(standingIn({ shown, offered }, [{ doc_id: 'a' }])).toEqual(
		offered.filter(({ key }) => key !== 'score'),
	);
});

/** A detail of each kind a form offers: its column's type, the kind a plain table knows it as, and two values of it as
 *  an answer is read, the lesser first. */
const DETAILS = [
	['word', 'string', 'text', 'ash', 'oak'],
	['count', 'uint16', 'integer', 2, 10],
	['share', 'float', 'float', 0.25, 0.5],
	['price', 'decimal128(9, 2)', 'decimal', '-50.25', '-4.50'],
	['day', 'date32[day]', 'date', '1912-04-15', '2026-01-31'],
	[
		'seen',
		'timestamp[us, tz=UTC]',
		'timestamp',
		'1912-04-15T02:20:00+00:00',
		'2026-01-31T12:00:00+00:00',
	],
	['sent', 'timestamp[ms]', 'timestamp', '1912-04-15T02:20:00', '2026-01-31T12:00:00'],
	['opens', 'time64[us]', 'time', '08:30:00', '12:00:00'],
	['lasts', 'duration[s]', 'duration', 90, 3600],
	['open', 'bool', 'boolean', false, true],
] as const;

describe('the details of a dataset, of every kind a line is written of', () => {
	const view = new DatasetView(
		v.parse(DatasetDescriptorSchema, {
			id: 'demo~acme$letters',
			tables: {
				letters: {
					name: 'letters',
					row_count: 2,
					version: 1,
					columns: [
						column('letter', 'string'),
						column('scan', 'binary'),
						...DETAILS.map(([name, type]) => column(name, type)),
					],
					indexes: [],
				},
			},
			declared: {
				identity: { key_fields: ['letter'], doc_key: 'letter' },
				document: { table: 'letters', media_blob: 'scan', kind: 'image' },
				// A stamp may name a column of bytes, which are written nowhere.
				display: {
					metadata: ['scan', ...DETAILS.map(([name]) => name)].map((name) => ({
						field: name,
						label: name,
					})),
				},
				search: { row_table: 'letters', filterable: [] },
			},
		}),
	);
	const row = (letter: string, at: 3 | 4): Hit => ({
		letter,
		scan: new Uint8Array([1, 2]),
		...Object.fromEntries(DETAILS.map((detail) => [detail[0], detail[at]])),
	});
	const [less, more] = [row('a', 3), row('b', 4)];
	const written = (at: 3 | 4) =>
		DETAILS.map((detail) => cellText({ kind: detail[2] }, detail[at], PAGE_CHARS));
	const isDetail = ({ field }: { field?: string }) => DETAILS.some(([name]) => name === field);
	const details = hitColumns(view).filter(isDetail);

	it('are written as a plain table writes them, on a card, in both tables and in the file', () => {
		expect(view.metadata(more).map(({ value }) => value)).toEqual(written(4));
		expect(details.map(({ render }) => render(more))).toEqual(written(4));
		expect(
			documentColumns(view)
				.filter(isDetail)
				.map(({ get }) => get(more)),
		).toEqual(written(4));
		// A number below zero is written as its digits, where a text that begins so is kept from running as a formula.
		const file = listedCsv(
			[less],
			details.map((c) => ({ ...c, text: c.render })),
		);
		expect(file.split('\r\n')[1]).toBe(written(3).join(','));
	});

	it.each(details.map((c) => [c.label, c] as const))('are sorted by what %s holds', (_, by) => {
		const table = new HitTableView();
		table.toggleSort(by);
		expect(table.listed([less, more], details, details)).toEqual([more, less]);
		table.toggleSort(by);
		expect(table.listed([more, less], details, details)).toEqual([less, more]);
	});
});

it('offers for a map’s statistics the numbers its own table holds, and none of the documents’ alone', () => {
	const { declared, tables } = FILMS.descriptor;
	const mapped = new DatasetView({
		...FILMS.descriptor,
		tables: {
			...tables,
			shots: {
				...tables['shots']!,
				columns: [
					...tables['shots']!.columns,
					{ ...column('words', 'int32'), vector_dim: null, is_blob: false },
				],
			},
		},
		declared: {
			...declared,
			atlas: [
				{ name: 'text', x: 'x', y: 'y', cluster: null, table: 'shots', channels: [], topics: [] },
			],
			search: { ...declared.search!, filterable: ['doc_id', 'words'] },
		},
	});
	expect(numberColumns(mapped, 'text')).toEqual([{ name: 'words', label: 'Words' }]);
});
