import { describe, expect, it } from 'vitest';
import * as v from 'valibot';
import { SuggestionSchema } from '#lib/api/descriptors.api.ts';
import {
	LEAVE_OUT,
	NO_TIME_BASE,
	answer,
	columnsAnswer,
	confirmed,
	describeForm,
	labelAnswer,
	offersAt,
	optionAnswer,
	requestBody,
	take,
} from './form.ts';

// The owner's video corpus in miniature, as the viewer suggests it
// (`services/viewer/tests/test_a_dataset_is_suggested_the_descriptor_its_tables_tell.py`).
const ABSENT = { state: 'absent', value: null, candidates: [], stated_by: null, reason: null };
const stated = <T>(value: T, reason: string) => ({
	state: 'stated',
	value,
	candidates: [],
	stated_by: 'lance',
	reason,
});
const suggested = <T>(value: T, reason: string) => ({
	state: 'suggested',
	value,
	candidates: [],
	stated_by: null,
	reason,
});
const asked = <T>(reason: string, ...candidates: T[]) => ({
	state: 'asked',
	value: null,
	candidates,
	stated_by: null,
	reason,
});
const model = asked<string>('only-a-person-knows');

// Read through the door's own schema, so the fixture is a body the viewer could answer.
const PEOPLE = {
	nodes: [{ label: 'Person', table: 'people', key: 'no', name: 'full name' }],
	relationships: [],
};

const FILMS = v.parse(SuggestionSchema, {
	dataset: 'lake~acme$films',
	declared_by: null,
	document: suggested(
		{
			table: 'documents',
			media_blob: 'media_blob',
			mime: suggested('media_mime', 'mime-column-name'),
			kind: suggested('video', 'mime-sample'),
			thumbnail: suggested('thumbnail', 'thumbnail-name'),
			thumbnail_mime: suggested('thumbnail_mime', 'mime-column-name'),
			time_base: asked(
				'int32-pairs',
				{ num: 'rate_n', den: 'rate_d' },
				{ num: 'rate_d', den: 'rate_n' },
			),
			title: asked('text-columns', 'namn'),
			metadata: asked('detail-columns', 'namn'),
		},
		'blob-column',
	),
	search: asked(
		'full-text-tables',
		{
			row_table: 'chunk_frames',
			fts: stated({ table: 'chunk_frames', column: 'caption' }, 'full-text-index'),
			filterable: asked('filter-columns', 'doc_id', 'chunk_id', 'frame_idx'),
			key_fields: asked('id-column-name', 'doc_id', 'chunk_id'),
			doc_key: suggested('doc_id', 'shared-id-column'),
			time: ABSENT,
			body: suggested('caption', 'full-text-column'),
			title: ABSENT,
			caption: ABSENT,
			metadata: asked('detail-columns', 'frame_idx'),
			alignments: ABSENT,
		},
		{
			row_table: 'chunks',
			fts: stated({ table: 'chunks', column: 'text' }, 'full-text-index'),
			filterable: {
				...suggested(['doc_id', 'doc_topic'], 'filter-index'),
				candidates: ['doc_id', 'chunk_id', 'namn', 'doc_topic'],
			},
			key_fields: asked('id-column-name', 'doc_id', 'chunk_id'),
			doc_key: suggested('doc_id', 'shared-id-column'),
			time: suggested({ start: 'start', end: 'end' }, 'start-end-names'),
			body: suggested('text', 'full-text-column'),
			title: asked('text-columns', 'namn', 'doc_topic'),
			caption: asked('text-columns', 'namn', 'doc_topic'),
			metadata: asked('detail-columns', 'namn', 'doc_topic', 'score'),
			alignments: ABSENT,
		},
	),
	atlas: [{ name: 'atlas', table: 'chunks', x: 'atlas_x', y: 'atlas_y', cluster: 'atlas_cluster' }],
	frames: suggested('chunk_frames.frame_blob', 'frame-index-column'),
	diarization: ABSENT,
	topics: ABSENT,
	graph: suggested(PEOPLE, 'graph-tables'),
	vectors: [
		{
			table: 'chunks',
			column: 'text_embedding',
			dim: 2,
			metric: 'cosine',
			source: suggested('text', 'embedding-functions-hint'),
			model,
		},
	],
	embeddings: asked('vector-columns', 'chunks.text_embedding', 'chunks.caption_embedding'),
	scores: asked('score-column-name', { table: 'chunks', column: 'score', model }),
	answers: null,
});

const paths = (fields: { path: string }[]): string[] => fields.map((f) => f.path);

describe('the describe form', () => {
	it('groups what is asked, what is suggested and what the tables state, and counts what is required', () => {
		const form = describeForm(FILMS, {});
		const of = (state: string) =>
			form.fields.filter((f) => f.state === state && f.kind !== 'fact').map((f) => f.path);
		expect(of('asked')).toEqual([
			'document.time_base',
			'document.title',
			'document.metadata',
			'search',
			'embeddings',
			'vectors.chunks.text_embedding.model',
			'scores',
		]);
		expect(of('suggested')).toEqual([
			'document',
			'document.kind',
			'document.mime',
			'document.thumbnail',
			'document.thumbnail_mime',
			'frames',
			'graph',
		]);
		expect(paths(form.fields.filter((f) => f.kind === 'fact' && f.state === 'stated'))).toEqual([
			'vectors.chunks.text_embedding',
			'atlas.atlas',
		]);
		expect(paths(form.fields.filter((f) => f.state === 'absent'))).toEqual([
			'diarization',
			'topics',
		]);
		// No title is named though a column could be one: the door refuses that, naming the columns, so the form does.
		// Each leads to the role that answers it.
		expect(form.missing).toEqual([
			{ path: 'search', title: 'Table of items' },
			{ path: 'document.title', title: 'A title (namn could be one)' },
		]);
		expect(form.fields[0]).toMatchObject({
			value: 'documents.media_blob',
			reason: 'The one column of blobs outside the frames.',
			options: [
				{ value: 'documents.media_blob', label: 'documents.media_blob' },
				{ value: LEAVE_OUT, label: 'Leave it out' },
			],
		});
	});

	it('asks a film or a recording for its rate from the int32 column pairs, says a pipeline must add one where there are none, and asks a picture nothing', () => {
		const rate = describeForm(FILMS, {}).fields.find((f) => f.path === 'document.time_base')!;
		expect(rate).toMatchObject({
			options: [
				{ value: '["rate_n","rate_d"]', label: 'rate_n / rate_d' },
				{ value: '["rate_d","rate_n"]', label: 'rate_d / rate_n' },
				{ value: LEAVE_OUT, label: 'Leave it out' },
			],
		});
		const answers = answer({}, 'document.time_base', optionAnswer(rate, '["rate_n","rate_d"]'));
		expect(requestBody(FILMS, answers).answers['document.time_base']).toEqual(['rate_n', 'rate_d']);

		const document = FILMS.document.value!;
		const none = {
			...FILMS,
			document: { ...FILMS.document, value: { ...document, time_base: ABSENT } },
		};
		expect(describeForm(v.parse(SuggestionSchema, none), {}).fields).toContainEqual(
			expect.objectContaining({ path: 'document.time_base', kind: 'fact', text: NO_TIME_BASE }),
		);
		const picture = describeForm(FILMS, answer({}, 'document.kind', 'image'));
		expect(paths(picture.fields)).not.toContain('document.time_base');
	});

	it('swaps in the dependent roles of the row table chosen, dropping what the other one was answered', () => {
		let answers = answer({}, 'search', 'chunks');
		answers = answer(answers, 'search.key_fields', ['doc_id', 'chunk_id']);
		const chunks = describeForm(FILMS, answers);
		expect(chunks.fields.find((f) => f.path === 'search.filterable')).toMatchObject({
			value: ['doc_id', 'doc_topic'],
			options: [
				{ value: 'doc_id' },
				{ value: 'chunk_id' },
				{ value: 'namn' },
				{ value: 'doc_topic' },
			],
		});
		expect(chunks.fields.find((f) => f.path === 'search.time')).toMatchObject({
			value: '["start","end"]',
			options: [{ label: 'start – end' }, { value: LEAVE_OUT }],
		});
		expect(chunks.missing.map((m) => m.title)).toEqual(['A title (namn, doc_topic could be one)']);
		answers = answer(answers, 'search.title', ['namn']);
		expect(describeForm(FILMS, answers).missing).toEqual([]);

		answers = answer(answers, 'search', 'chunk_frames');
		expect(answers).toEqual({ search: 'chunk_frames' });
		const frames = describeForm(FILMS, answers);
		expect(frames.fields.find((f) => f.path === 'search.body')).toMatchObject({
			value: 'caption',
		});
		expect(frames.fields.find((f) => f.path === 'search.time')).toMatchObject({
			state: 'absent',
			text: 'Nothing in the tables fits',
		});
		expect(frames.missing.map((m) => m.title)).toEqual(['Item key', 'A title (namn could be one)']);
	});

	it('a score column chosen requires its model, and leaving it out again drops both', () => {
		const chosen = answer(
			{ search: 'chunks', 'search.key_fields': ['doc_id'], 'search.title': ['namn'] },
			'scores',
			'chunks.score',
		);
		expect(paths(describeForm(FILMS, chosen).fields)).toContain('scores.model');
		expect(describeForm(FILMS, chosen).missing.map((m) => m.title)).toEqual([
			'Model behind chunks.score',
		]);
		const left = answer({ ...chosen, 'scores.model': 'scorer-2' }, 'scores', null);
		expect(left).toEqual({
			search: 'chunks',
			'search.key_fields': ['doc_id'],
			'search.title': ['namn'],
			scores: null,
		});
		expect(describeForm(FILMS, left).missing).toEqual([]);
		// The vectors rows are compared by record their model too: chosen, it is required.
		// A description saved before this was required names the vectors and no model: the form says why it is asked, and
		// leaves nothing out on its own.
		const saved = { ...left, embeddings: 'chunks.text_embedding' };
		const form = describeForm(FILMS, saved);
		expect(form.missing.map((m) => m.title)).toEqual(['Model behind chunks.text_embedding']);
		expect(form.fields.find((f) => f.path === 'vectors.chunks.text_embedding.model')).toMatchObject(
			{
				required: true,
				note: expect.stringContaining('records the model that made them'),
			},
		);
		expect(requestBody(FILMS, saved).answers.embeddings).toBe('chunks.text_embedding');
		const named = { ...saved, 'vectors.chunks.text_embedding.model': 'text-encoder-1' };
		expect(
			describeForm(FILMS, named).fields.find(
				(f) => f.path === 'vectors.chunks.text_embedding.model',
			),
		).toMatchObject({ value: 'text-encoder-1', note: null });
	});

	it('sends only the answers to the choices shown, in the door’s shapes', () => {
		let answers = answer({}, 'search', 'chunks');
		const of = (path: string) => describeForm(FILMS, answers).fields.find((f) => f.path === path)!;
		answers = answer(answers, 'search.key_fields', ['doc_id', 'chunk_id']);
		answers = answer(
			answers,
			'search.metadata',
			columnsAnswer(of('search.metadata'), ['doc_topic']),
		);
		answers = answer(answers, 'embeddings', 'chunks.text_embedding');
		answers = answer(answers, 'vectors.chunks.text_embedding.model', '  text-encoder-1 ');
		answers = answer(answers, 'scores.model', '');
		const time = describeForm(FILMS, answers).fields.find((f) => f.path === 'search.time')!;
		answers = answer(
			answers,
			'search.time',
			optionAnswer(time, time.kind === 'one' ? time.value! : ''),
		);
		answers = answer(answers, 'frames', optionAnswer(time, LEAVE_OUT));
		// A stated role is never a person's to answer.
		answers = { ...answers, 'search.fts': 'text' };

		expect(requestBody(FILMS, answers)).toEqual({
			answers: {
				search: 'chunks',
				'search.key_fields': ['doc_id', 'chunk_id'],
				'search.metadata': [{ field: 'doc_topic', label: 'doc_topic' }],
				'search.time': ['start', 'end'],
				embeddings: 'chunks.text_embedding',
				'vectors.chunks.text_embedding.model': 'text-encoder-1',
				frames: null,
			},
		});
	});

	it('offers a column every role it could play and takes or gives up one, as answering the role does', () => {
		let answers = answer({}, 'search', 'chunks');
		const at = (column: string | null, table = 'chunks') =>
			offersAt(describeForm(FILMS, answers), table, column).map((o) => [o.field.path, o.on]);
		expect(at('doc_topic')).toEqual([
			['search.filterable', true],
			['search.title', false],
			['search.caption', false],
			['search.metadata', false],
		]);
		expect(at(null)).toEqual([['search', true]]);
		const offer = (column: string, path: string) =>
			offersAt(describeForm(FILMS, answers), 'chunks', column).find((o) => o.field.path === path)!;

		answers = take(answers, offer('doc_topic', 'search.filterable'));
		answers = take(answers, offer('namn', 'search.title'));
		answers = take(answers, offer('start', 'search.time'));

		expect(answers).toEqual({
			search: 'chunks',
			'search.filterable': ['doc_id'],
			'search.title': ['namn'],
			// Held, it is left out.
			'search.time': null,
		});
		// The items' table is required: it is given up only for another.
		const rows = offersAt(describeForm(FILMS, answers), 'chunks', null)[0]!;
		expect(take(answers, rows)).toBe(answers);
	});

	it('pre-fills an edit from the answers a person saved, the labels they gave kept', () => {
		const saved = {
			search: 'chunks',
			'search.key_fields': ['doc_id', 'chunk_id'],
			'search.metadata': [{ field: 'doc_topic', label: 'Topic' }],
		};
		const form = describeForm({ ...FILMS, declared_by: 'person', answers: saved }, saved);
		const metadata = form.fields.find((f) => f.path === 'search.metadata')!;
		expect(metadata).toMatchObject({ value: ['doc_topic'] });
		expect(columnsAnswer(metadata, ['doc_topic', 'namn'])).toEqual([
			{ field: 'doc_topic', label: 'Topic' },
			{ field: 'namn', label: 'namn' },
		]);
		// A label is the person's to edit, and left blank it is the column's own name.
		if (metadata.kind !== 'many') throw new Error('details are ticked');
		expect(labelAnswer(metadata, 'doc_topic', 'Ämne')).toEqual([
			{ field: 'doc_topic', label: 'Ämne' },
		]);
		expect(labelAnswer(metadata, 'doc_topic', ' ')).toEqual([
			{ field: 'doc_topic', label: 'doc_topic' },
		]);
	});

	it('states a graph whole, from the suggestion or where none is, and names what of it is still to be said', () => {
		const ready = {
			search: 'chunks',
			'search.key_fields': ['doc_id', 'chunk_id'],
			'search.title': ['namn'],
		};
		const graphOf = (form: ReturnType<typeof describeForm>) =>
			form.fields.find((f) => f.path === 'graph')!;
		const filled = graphOf(describeForm(FILMS, ready));
		expect(filled).toMatchObject({
			kind: 'graph',
			value: { nodes: [{ label: 'Person' }] },
			places: [{ table: 'people', column: null }],
			pending: true,
		});
		const kept = confirmed(ready, filled);
		expect(graphOf(describeForm(FILMS, kept)).pending).toBe(false);
		expect(requestBody(FILMS, kept).answers['graph']).toEqual(FILMS.graph.value);

		const nothing = { ...FILMS, graph: ABSENT } as typeof FILMS;
		expect(graphOf(describeForm(nothing, ready))).toMatchObject({ value: null, options: [] });
		const relationship = { type: 'KNOWS', table: 'met', source: 'Person', target: 'Person' };
		const begun = answer(ready, 'graph', {
			nodes: FILMS.graph.value!.nodes,
			relationships: [
				{ ...relationship, source_key: 'a', target_key: '', kind: null, description: null },
			],
		});
		expect(describeForm(nothing, begun).missing).toEqual([
			{ path: 'graph', title: 'KNOWS: the column naming its Person at the other end' },
		]);

		// One table of it the reader may not write leaves the whole of it out, on the wire too.
		const writable = { chunks: true, documents: true, chunk_frames: true };
		expect(graphOf(describeForm(FILMS, ready, writable))).toMatchObject({
			value: null,
			options: [],
		});
		expect(requestBody(FILMS, ready, writable).answers['graph']).toBeNull();
	});
});
