import * as v from 'valibot';
import { describe, expect, it, onTestFinished } from 'vitest';
import { DatasetDescriptorSchema, DatasetView, setActiveTable } from './descriptor';
import type { Row } from '@workbench/arrow/rows';

// A transcripts-shaped descriptor (3-part identity, time axis, media, all modes).
const TRANSCRIPTS = {
	id: 'transcripts_v2',
	tables: {
		chunks: {
			name: 'chunks',
			row_count: 100,
			version: 3,
			columns: [
				{ name: 'doc_id', arrow_type: 'string', nullable: false },
				{
					name: 'semantic_vec',
					arrow_type: 'fixed_size_list<float>[2048]',
					nullable: true,
					vector_dim: 2048,
				},
			],
			indexes: [],
		},
	},
	declared: {
		identity: {
			key_fields: ['doc_id', 'seg_id', 'chunk_id'],
			doc_key: 'doc_id',
			doc_key_pattern: '^[a-f0-9]{16}$',
		},
		document: {
			table: 'documents',
			media_blob: 'media_blob',
			mime: 'media_mime',
			thumbnail: 'thumbnail',
		},
		time: { start: 'start', end: 'end' },
		display: {
			title: ['title_name', 'audio_path', 'doc_id'],
			body: 'text',
			caption: 'caption',
			metadata: [
				{ field: 'title_name', label: 'Name' },
				{ field: 'ref_code', label: 'Ref' },
			],
		},
		search: {
			row_table: 'chunks',
			fts: { table: 'chunks', column: 'text' },
			vectors: {
				semantic: { table: 'chunks', column: 'semantic_vec', dim: 2048, query_encoder: 'text' },
				visual: {
					table: 'chunk_frames',
					column: 'frame_embedding',
					dim: 2048,
					query_encoder: 'image',
				},
				scene: {
					table: 'chunk_frames',
					column: 'caption_embedding',
					dim: 2048,
					query_encoder: 'text',
					caption_source: 'caption',
				},
			},
			filterable: ['language', 'title_name', 'ref_code'],
			rerank: true,
		},
		atlas: [
			{
				name: 'text',
				x: 'atlas_x',
				y: 'atlas_y',
				cluster: 'atlas_cluster',
				table: 'chunks',
				channels: [
					{ name: 'language', column: 'language' },
					{ name: 'topic', broadest_prefix: 'topic_l' },
				],
			},
		],
		capabilities: { diarization: 'speaker_turns', voice: 'speaker_embeddings.embedding' },
	},
};

// A structurally different corpus: single-key identity, NO time axis, no vectors.
const IMAGES = {
	id: 'images',
	tables: {
		items: {
			name: 'items',
			row_count: 5,
			version: 1,
			columns: [{ name: 'item_id', arrow_type: 'string', nullable: false }],
			indexes: [],
		},
	},
	declared: {
		identity: { key_fields: ['item_id'], doc_key: 'item_id', doc_key_pattern: '.*' },
		document: { table: 'items', media_blob: 'blob', mime: 'mime' },
		time: null,
		display: {
			title: ['label'],
			body: 'caption',
			caption: null,
			metadata: [{ field: 'label', label: 'Label' }],
		},
		search: {
			row_table: 'items',
			fts: { table: 'items', column: 'caption' },
			vectors: {},
			filterable: ['label'],
			rerank: false,
		},
		atlas: [],
		capabilities: {},
	},
};

function view(raw: unknown): DatasetView {
	return new DatasetView(v.parse(DatasetDescriptorSchema, raw));
}

describe('DatasetView — transcripts corpus', () => {
	const v = view(TRANSCRIPTS);

	it('composes the row key from the descriptor identity, not a hardcoded shape', () => {
		const row = { doc_id: 'abc', seg_id: 2, chunk_id: 7 } as Row;
		expect(v.rowKey(row)).toBe('abc|2|7');
		expect(v.keyFields).toEqual(['doc_id', 'seg_id', 'chunk_id']);
	});

	it('picks the first non-empty declared title field', () => {
		expect(v.title({ title_name: 'Press conf', audio_path: 'x.mp4', doc_id: 'abc' } as Row)).toBe(
			'Press conf',
		);
		expect(v.title({ title_name: null, audio_path: 'x.mp4', doc_id: 'abc' } as Row)).toBe('x.mp4');
		expect(v.title({ doc_id: 'abc' } as Row)).toBe('abc');
	});

	it('resolves body, caption, and declared metadata rows', () => {
		const row = { text: 'hello', caption: 'a frame', title_name: 'N', ref_code: 'R1' } as Row;
		expect(v.body(row)).toBe('hello');
		expect(v.caption(row)).toBe('a frame');
		expect(v.metadata(row)).toEqual([
			{ field: 'title_name', label: 'Name', value: 'N' },
			{ field: 'ref_code', label: 'Ref', value: 'R1' },
		]);
	});

	it('says of an item what neither its title nor the length beside it says already', () => {
		const { display } = TRANSCRIPTS.declared;
		const timed = view({
			...TRANSCRIPTS,
			declared: {
				...TRANSCRIPTS.declared,
				display: {
					...display,
					metadata: [...display.metadata, { field: 'duration', label: 'Seconds' }],
				},
			},
		});
		const row = { title_name: 'N', ref_code: 'R1', duration: 13.2225625 } as Row;
		expect(timed.facts(row, true).map((fact) => fact.label)).toEqual(['Ref']);
		// Where no clock stands beside the item, its length is said here or nowhere.
		expect(timed.facts(row, false).map((fact) => fact.label)).toEqual(['Ref', 'Seconds']);
	});

	it('derives search modes from declared bindings', () => {
		expect(v.searchModes).toEqual([
			'fts',
			'semantic',
			'visual',
			'scene',
			'scene_fts',
			'hybrid',
			'all',
		]);
		expect(v.hasMode('hybrid')).toBe(true);
	});

	it('normalizes relevance so higher is always better', () => {
		expect(v.relevanceOf({ _distance: 0.4 } as Row, 'semantic')).toBeCloseTo(1.6);
		expect(v.relevanceOf({ _score: 3 } as Row, 'fts')).toBe(3);
		// A fused row's score is its fusion's, not the leg's own it happened to come from.
		expect(v.relevanceOf({ _rrf: 0.03, _score: 9, _distance: 0.1 } as Row, 'all')).toBe(0.03);
	});

	it('exposes atlas channels including broadest-prefix', () => {
		expect(v.atlasChannels('text')).toEqual(['language', 'topic']);
	});

	it('reports capabilities from the descriptor', () => {
		expect(v.hasCapability('diarization')).toBe(true);
		expect(v.hasCapability('graph')).toBe(false);
	});
});

describe('DatasetView — structurally different corpus (acid-test shape)', () => {
	const v = view(IMAGES);

	it.each([
		{ key_fields: ['letter', 'volume'], doc_key: 'volume' },
		{ key_fields: ['letter'], doc_key: 'volume' },
	])('names an item by its document first, wherever its key has it: %o', (identity) => {
		const letters = view({ ...IMAGES, declared: { ...IMAGES.declared, identity } });
		expect(letters.keyPath({ letter: 'no 2/1712', volume: 'v1' } as Row)).toEqual([
			'v1',
			'no%202%2F1712',
		]);
	});

	it.each([
		{ holds: 'still images', document: { kind: 'image' }, capabilities: {}, pictured: true },
		{ holds: 'recordings', document: { kind: 'audio' }, capabilities: {}, pictured: false },
		{
			holds: 'films with stills',
			document: { thumbnail: 'still' },
			capabilities: {},
			pictured: true,
		},
		{
			holds: 'films with frames',
			document: { kind: 'video' },
			capabilities: { frames: 'f' },
			pictured: true,
		},
		{ holds: 'texts', document: null, capabilities: {}, pictured: false },
	])(
		'of $holds, its lists are drawn with pictures: $pictured',
		({ document, capabilities, pictured }) => {
			const films = { ...IMAGES.declared.document, kind: 'video' };
			const declared = {
				...IMAGES.declared,
				document: document && { ...films, ...document },
				capabilities,
			};
			expect(view({ ...IMAGES, declared }).hasPreview).toBe(pictured);
		},
	);

	it.each([
		{ of: 'the text, on a search of its own', on: 'lines', title: ['name'], out: true },
		{ of: 'the title itself, on the default search', on: null, title: ['name'], out: false },
		{ of: 'text of items that declare no title', on: 'lines', title: [], out: false },
		{ of: 'nothing, by a search with no words', on: 'faces', title: ['name'], out: false },
	])('a search by words of $of leaves the titles out: $out', ({ on, title, out }) => {
		const search = (name: string, column: string | null) => ({
			name,
			row_table: 'pages',
			fts: column === null ? null : { table: 'pages', column },
			vectors: {},
			rerank: false,
			filterable: [],
		});
		const searches = [search('names', 'name'), search('lines', 'body'), search('faces', null)];
		const display = { ...IMAGES.declared.display, title };
		const declared = { ...IMAGES.declared, display, search: searches[0], searches };
		setActiveTable(on);
		onTestFinished(() => setActiveTable(null));
		const of = view({ ...IMAGES, declared });
		expect(of.leavesTitlesOut).toBe(out);
		// The search the page is on says which ways there are, whatever the default search has.
		expect(of.hasMode('fts')).toBe(on !== 'faces');
	});

	it('handles a single-field identity', () => {
		expect(v.rowKey({ item_id: 'i9' } as Row)).toBe('i9');
	});

	it('reports no time axis and no vector modes (fts only)', () => {
		expect(v.hasTime).toBe(false);
		expect(v.time({ item_id: 'i9' } as Row)).toBeNull();
		expect(v.searchModes).toEqual(['fts']);
	});

	it('carries a dataset param for a non-default dataset', () => {
		const nonDefault = view(IMAGES).withDatasetParam(false);
		expect(nonDefault.datasetParam()).toBe('images');
	});
});

describe('type-category model — schema-agnostic by Lance type', () => {
	const v = view(TRANSCRIPTS);

	it('treats every embedding as ONE uniform category (text/pixel/scene alike)', () => {
		const spaces = v.vectorSpaces;
		expect(spaces.map((s) => s.key)).toEqual(['semantic', 'visual', 'scene']);
		// the ONLY per-space distinction is on-row-table vs frame-join — from the binding
		expect(spaces.find((s) => s.key === 'semantic')?.onRowTable).toBe(true);
		expect(spaces.find((s) => s.key === 'visual')?.onRowTable).toBe(false);
		expect(spaces.find((s) => s.key === 'scene')?.captionSource).toBe('caption');
	});

	it('a NEW text-encoder embedding key flows through as a mode with ZERO code edits', () => {
		const withDense = structuredClone(TRANSCRIPTS);
		withDense.tables.chunks.columns.push({
			name: 'dense_vec',
			arrow_type: 'fixed_size_list<float>[1024]',
			nullable: true,
			vector_dim: 1024,
		});
		(withDense.declared.search.vectors as Record<string, unknown>).dense = {
			table: 'chunks',
			column: 'dense_vec',
			dim: 1024,
			query_encoder: 'text',
		};
		const dv = view(withDense);
		expect(dv.vectorSpaces.map((s) => s.key)).toContain('dense');
		expect(dv.searchModes).toContain('dense'); // a text-queryable space surfaces — the point
	});

	it('a foreign-encoder embedding is enumerated but NOT offered as a search mode', () => {
		// A voiceprint space (query_encoder the search box can't produce) is a real
		// declared space — it shows up in vectorSpaces — but advertising it as a
		// text/image search mode would 400 in the backend, so searchModes omits it.
		const withAudio = structuredClone(TRANSCRIPTS);
		withAudio.tables.chunks.columns.push({
			name: 'voice_vec',
			arrow_type: 'fixed_size_list<float>[256]',
			nullable: true,
			vector_dim: 256,
		});
		(withAudio.declared.search.vectors as Record<string, unknown>).audio = {
			table: 'chunks',
			column: 'voice_vec',
			dim: 256,
			query_encoder: 'audio',
		};
		const av = view(withAudio);
		expect(av.vectorSpaces.map((s) => s.key)).toContain('audio'); // enumerated
		expect(av.searchModes).not.toContain('audio'); // but not a search-box mode
	});
});
