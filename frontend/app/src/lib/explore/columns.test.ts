/**
 * A table's columns are keyed for Svelte's keyed `{#each}`, which throws `each_key_duplicate` on two equal keys and
 * takes the whole page down with it. A column for a role the table plays (the thumbnail, the time span, the body)
 * and a column for a field the dataset declares are different columns even when the field is named like the role:
 * the demo films (as `scripts/seed_demo_corpus.py` stamps them) declare a metadata field `duration` and a time
 * binding, whose own column is the duration too.
 */
import { DatasetDescriptorSchema, DatasetView } from '@workbench/explorer-api/descriptor';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { documentColumns, hitColumns } from './columns.ts';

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

const duplicates = (keys: string[]): string[] => keys.filter((k, i) => keys.indexOf(k) !== i);

describe('a dataset whose declared field is named like a role', () => {
	it('keys every column of its documents table apart', () => {
		const cols = documentColumns(FILMS);
		expect(duplicates(cols.map((c) => c.key))).toEqual([]);
		expect(cols.map((c) => c.label)).toEqual(['Thumbnail', 'Seconds', 'Duration']);
	});

	it('keys every column of its hits table apart', () => {
		const cols = hitColumns(FILMS);
		expect(duplicates(cols.map((c) => c.key))).toEqual([]);
		expect(cols.map((c) => c.label)).toContain('Seconds');
		expect(cols.map((c) => c.label)).toContain('Length');
	});
});
