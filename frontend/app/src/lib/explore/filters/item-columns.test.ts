import { DatasetDescriptorSchema, DatasetView } from '@workbench/explorer-api/descriptor';
import * as v from 'valibot';
import { expect, it } from 'vitest';
import { describedAs, groupFilter } from './item-columns.ts';

const column = (name: string) => ({ name, arrow_type: 'string', nullable: true });
const channel = (name: string, column: string | null, broadest_prefix: string | null = null) => ({
	name,
	column,
	broadest_prefix,
});
const space = (name: string, table: string) => ({
	name,
	x: 'x',
	y: 'y',
	cluster: 'kind',
	table,
	channels: [channel('language', 'lang'), channel('topic', null, 'topic_l')],
});
const view = new DatasetView(
	v.parse(DatasetDescriptorSchema, {
		id: 'lake~acme$letters',
		tables: {
			chunks: {
				name: 'chunks',
				row_count: 1,
				version: 1,
				columns: ['no', 'lang', 'kind', 'topic_l0', 'topic_l2', 'topic_l10'].map(column),
				indexes: [],
			},
		},
		capabilities: [],
		declared: {
			identity: { doc_key: 'no', key_fields: ['no'] },
			display: { title: [], metadata: [{ field: 'no', label: 'Letter' }] },
			atlas: [space('text', 'chunks'), space('image', 'frames')],
			search: { row_table: 'chunks' },
		},
	}),
);

it('a column is called what the description calls it, a topic layer by the channel that reads it', () => {
	expect(
		['no', 'lang', 'topic_l10', 'topic_l2'].map((name) => describedAs(view, 'chunks', name)),
	).toEqual(['Letter', 'Language', 'Topic', undefined]);
});

it('a group of the map is a filter on the column it stands in, and on none where the map is of another table', () => {
	const of = (map: string, by: string, label = 'Trade') =>
		groupFilter(view, 'chunks', map, { by, label });
	expect(of('text', 'topic')).toEqual({ column: 'topic_l10', op: 'eq', value: 'Trade' });
	expect(of('text', 'cluster', '3')).toEqual({ column: 'kind', op: 'eq', value: '3' });
	expect([of('text', 'none'), of('text', 'topic', ''), of('image', 'topic')]).toEqual([
		null,
		null,
		null,
	]);
});
