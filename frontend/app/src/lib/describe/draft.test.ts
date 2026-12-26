import { describe, expect, it } from 'vitest';
import * as v from 'valibot';
import { SuggestionSchema } from '#lib/api/descriptors.api.ts';
import type { DatasetSchema, SchemaTable } from '#lib/api/datasets.api.ts';
import { drafted } from './draft.ts';
import { answer, describeForm } from './form.ts';

const ABSENT = { state: 'absent', value: null, candidates: [], stated_by: null, reason: null };
const suggested = <T>(value: T, ...candidates: T[]) => ({
	state: 'suggested',
	value,
	candidates,
	stated_by: null,
	reason: 'blob-column',
});
const asked = <T>(...candidates: T[]) => ({
	state: 'asked',
	value: null,
	candidates,
	stated_by: null,
	reason: 'text-columns',
});
const rows = (row_table: string) => ({
	row_table,
	fts: ABSENT,
	filterable: ABSENT,
	key_fields: asked('id'),
	doc_key: suggested('doc_id'),
	time: ABSENT,
	body: suggested('text'),
	title: asked('text'),
	caption: ABSENT,
	metadata: ABSENT,
	alignments: ABSENT,
	atlas_x: suggested('east'),
	atlas_y: suggested('north'),
	atlas_cluster: asked('theme'),
	atlas_topics: asked('text'),
});

const SUGGESTION = v.parse(SuggestionSchema, {
	dataset: 'lake~acme$letters',
	declared_by: null,
	document: suggested({
		table: 'documents',
		media_blob: 'media',
		mime: ABSENT,
		kind: suggested('image'),
		thumbnail: ABSENT,
		thumbnail_mime: ABSENT,
		time_base: ABSENT,
		title: ABSENT,
		metadata: ABSENT,
	}),
	search: asked(rows('chunks'), rows('lines')),
	atlas: [],
	frames: suggested({
		table: 'chunks',
		picture: 'page',
		thumbnail: suggested('small'),
		thumbnail_mime: suggested('small_mime'),
	}),
	diarization: ABSENT,
	topics: ABSENT,
	graph: suggested({
		nodes: [
			{ label: 'Person', table: 'people', key: 'no', name: 'called' },
			{ label: 'Line', table: 'lines', key: 'id', passage: { document: 'doc_id', text: 'text' } },
		],
		relationships: [
			{
				type: 'NAMED_IN',
				table: 'naming',
				source: 'Person',
				target: 'Line',
				source_key: 'who',
				target_key: 'line',
			},
			{
				type: 'SERVES',
				table: 'people',
				source: 'Person',
				target: 'Person',
				source_key: 'no',
				target_key: 'serves',
			},
			{
				type: 'WROTE_IN',
				table: 'naming',
				source: 'Person',
				target: 'Line',
				source_key: 'who',
				target_key: 'line',
			},
		],
	}),
	vectors: [],
	embeddings: ABSENT,
	scores: ABSENT,
	answers: null,
});

const table = (name: string, ...fields: string[]): SchemaTable => ({
	name,
	version: 1,
	committed_at: '2026-12-22T09:00:00.000001Z',
	row_count: 1,
	fragments: 1,
	deleted_rows: 0,
	compaction: { target_rows: 1_048_576, deleted_share: 0.1 },
	fields: fields.map((field) => ({
		name: field,
		arrow_type: 'string',
		nullable: true,
		vector_dim: null,
		is_blob: false,
		text: true,
	})),
	fields_cut: 0,
	primary_key: [],
	indexes: [],
	indexes_cut: 0,
	roles: [{ role: 'items', name: 'as it is described now', columns: {}, suggested: false }],
});
const replaced = {
	table: 'naming',
	columns: ['line'],
	references: 'chunks',
	referenced_columns: ['id'],
	link: 'graph' as const,
	suggested: true,
};
const SCHEMA = {
	tables: [
		table('documents', 'doc_id', 'media'),
		table(
			'chunks',
			'id',
			'doc_id',
			'text',
			'east',
			'north',
			'theme',
			'page',
			'small',
			'small_mime',
		),
		table('lines', 'id', 'text'),
		table('people', 'no', 'called', 'serves'),
		table('naming', 'who', 'line'),
	],
	connections: [replaced],
} as unknown as DatasetSchema;

const GRAPH_LINKS = ['naming.who>people.no', 'naming.line>lines.id'];

describe('the schema as a description being filled in would have it', () => {
	const of = (answers: Record<string, never> | ReturnType<typeof answer>) => {
		const draft = drafted(SCHEMA, describeForm(SUGGESTION, answers));
		return {
			roles: Object.fromEntries(draft.tables.map((t) => [t.name, t.roles])),
			links: draft.connections.map(
				(c) => `${c.table}.${c.columns.join()}>${c.references}.${c.referenced_columns.join()}`,
			),
		};
	};

	it('draws what is filled in as suggested, and nothing of the description it replaces', () => {
		const { roles, links } = of({});

		expect(roles['documents']).toEqual([
			{ role: 'documents', name: null, columns: { media: ['media'] }, suggested: true },
		]);
		expect(roles['chunks']).toEqual([
			{
				role: 'frames',
				name: null,
				columns: { frame: ['page'], thumbnail: ['small'], thumbnail_mime: ['small_mime'] },
				suggested: true,
			},
		]);
		expect(roles['people']).toEqual([
			{
				role: 'entities',
				name: 'Person',
				columns: { key: ['no'], name: ['called'] },
				suggested: true,
			},
			{
				role: 'relationships',
				name: 'SERVES',
				columns: { source: ['no'], target: ['serves'] },
				suggested: true,
			},
		]);
		expect(roles['naming']).toMatchObject([
			{ role: 'mentions', name: 'NAMED_IN' },
			{ role: 'mentions', name: 'WROTE_IN' },
		]);
		// Two relationships read from the same columns are one wire.
		expect(roles['lines']).toMatchObject([{ role: 'passages', columns: { text: ['text'] } }]);
		expect(links).toEqual(GRAPH_LINKS);
	});

	it('follows an answer: its table is the items, not suggested any more, joined to the documents by the key both hold', () => {
		const items = answer(answer({}, 'search', 'chunks'), 'search.key_fields', ['id']);
		const chosen = answer(items, 'frames', null);
		const chunks = of(chosen);

		expect(chunks.roles['chunks']).toEqual([
			{
				role: 'items',
				name: null,
				columns: { key: ['id'], document_key: ['doc_id'], body: ['text'] },
				suggested: false,
			},
			// Placed by its columns' names, and coloured by nothing yet.
			{ role: 'atlas', name: null, columns: { x: ['east'], y: ['north'] }, suggested: true },
		]);
		expect(
			of(answer(chosen, 'search.atlas_topics', ['text'])).roles['chunks']?.[1]?.columns,
		).toEqual({
			x: ['east'],
			y: ['north'],
			topic: ['text'],
		});
		expect(of(answer(chosen, 'search.atlas_x', null)).roles['chunks']).toHaveLength(1);
		expect(chunks.links).toContain('chunks.doc_id>documents.doc_id');
		// A table without the key is the items all the same, joined to nothing.
		expect(of(answer({}, 'search', 'lines')).links).toEqual(GRAPH_LINKS);
		expect(of(answer({}, 'graph', null))).toMatchObject({ links: [], roles: { people: [] } });
	});
});
