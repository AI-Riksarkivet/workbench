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
	frames: ABSENT,
	diarization: ABSENT,
	topics: ABSENT,
	graph: suggested({ entities: 'kg_entities', clip_title: ABSENT }),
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
const graph = {
	table: 'kg_mentions',
	columns: ['source_entity_id'],
	references: 'kg_entities',
	referenced_columns: ['entity_id'],
	link: 'graph' as const,
	suggested: true,
};
const SCHEMA = {
	tables: [
		table('documents', 'doc_id', 'media'),
		table('chunks', 'id', 'doc_id', 'text'),
		table('lines', 'id', 'text'),
		table('kg_entities', 'entity_id'),
		table('kg_mentions', 'source_entity_id'),
	],
	connections: [graph],
} as unknown as DatasetSchema;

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
		expect(roles['chunks']).toEqual([]);
		expect(roles['kg_mentions']).toMatchObject([{ role: 'mentions' }]);
		expect(links).toEqual(['kg_mentions.source_entity_id>kg_entities.entity_id']);
	});

	it('follows an answer: its table is the items, not suggested any more, joined to the documents by the key both hold', () => {
		const chosen = answer(answer({}, 'search', 'chunks'), 'search.key_fields', ['id']);
		const chunks = of(chosen);

		expect(chunks.roles['chunks']).toEqual([
			{
				role: 'items',
				name: null,
				columns: { key: ['id'], document_key: ['doc_id'], body: ['text'] },
				suggested: false,
			},
		]);
		expect(chunks.links).toContain('chunks.doc_id>documents.doc_id');
		// A table without the key is the items all the same, joined to nothing.
		expect(of(answer({}, 'search', 'lines')).links).toEqual([
			'kg_mentions.source_entity_id>kg_entities.entity_id',
		]);
		expect(of(answer({}, 'graph', null))).toMatchObject({ links: [], roles: { kg_entities: [] } });
	});
});
