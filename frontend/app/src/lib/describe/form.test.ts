import { describe, expect, it } from 'vitest';
import * as v from 'valibot';
import { SuggestionSchema, type Answers } from '#lib/api/descriptors.api.ts';
import {
	LEAVE_OUT,
	NO_TIME_BASE,
	answer,
	columnsAnswer,
	confirmed,
	describeForm,
	describedForm,
	labelAnswer,
	offersAt,
	optionAnswer,
	requestBody,
	stillLost,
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
			atlas_x: asked('number-columns', 'chunk_id', 'frame_idx'),
			atlas_y: asked('number-columns', 'chunk_id', 'frame_idx'),
			atlas_cluster: asked('whole-number-columns', 'chunk_id', 'frame_idx'),
			atlas_topics: asked('text-columns', 'caption'),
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
			body: { ...suggested('text', 'full-text-column'), candidates: ['namn', 'doc_topic'] },
			title: asked('text-columns', 'namn', 'doc_topic'),
			caption: asked('text-columns', 'namn', 'doc_topic'),
			metadata: asked('detail-columns', 'namn', 'doc_topic', 'score'),
			alignments: ABSENT,
			atlas_x: ABSENT,
			atlas_y: ABSENT,
			atlas_cluster: ABSENT,
			atlas_topics: asked('text-columns', 'namn', 'doc_topic'),
		},
	),
	atlas: [{ name: 'atlas', table: 'chunks', x: 'atlas_x', y: 'atlas_y', cluster: 'atlas_cluster' }],
	frames: suggested(
		{
			table: 'chunk_frames',
			picture: 'frame_blob',
			thumbnail: suggested('frame_thumb', 'thumbnail-name'),
			thumbnail_mime: suggested('frame_thumb_mime', 'mime-column-name'),
		},
		'frame-index-column',
	),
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
			'frames.thumbnail',
			'frames.thumbnail_mime',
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
		const but = (roles: object) =>
			v.parse(SuggestionSchema, {
				...FILMS,
				document: { ...FILMS.document, value: { ...document, ...roles } },
			});
		expect(describeForm(but({ time_base: ABSENT }), {}).fields).toContainEqual(
			expect.objectContaining({ path: 'document.time_base', kind: 'fact', text: NO_TIME_BASE }),
		);
		const unsaid = but({ kind: asked('no-mime-sample', 'image', 'audio', 'video') });
		const picture = describeForm(unsaid, answer({}, 'document.kind', 'image'));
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
		// A column read as the item itself is no title of it.
		const read = answer(answers, 'search.body', 'doc_topic');
		expect(describeForm(FILMS, read).missing.map((m) => m.title)).toEqual([
			'A title (namn could be one)',
		]);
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
				'search.metadata': [{ field: 'doc_topic', label: 'Doc topic' }],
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
			['search.body', false],
			['search.title', false],
			['search.caption', false],
			['search.metadata', false],
			['search.atlas_topics', false],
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
			{ field: 'namn', label: 'Namn' },
		]);
		// A label is the person's to edit, and left blank it is the column's own name in words.
		if (metadata.kind !== 'many') throw new Error('details are ticked');
		expect(labelAnswer(metadata, 'doc_topic', 'Ämne')).toEqual([
			{ field: 'doc_topic', label: 'Ämne' },
		]);
		expect(labelAnswer(metadata, 'doc_topic', ' ')).toEqual([
			{ field: 'doc_topic', label: 'Doc topic' },
		]);
	});

	it('asks a role again whose answer the tables offer no more, says which, and sends nothing it does not show', () => {
		const saved = {
			document: 'reels.film',
			'document.title': ['namn'],
			search: 'chunks',
			'search.key_fields': ['doc_id', 'dropped'],
			'search.title': ['namn', 'dropped'],
			'search.caption': 'text',
			'search.filterable': ['dropped'],
			'search.metadata': [
				{ field: 'score', label: 'Doubt' },
				{ field: 'dropped', label: 'Dropped' },
				{ field: 'doc_topic', label: 'Topic' },
			],
			'search.time': ['start', 'dropped'],
			topics: null,
		};

		const form = describeForm(FILMS, saved);
		const held = (path: string) => form.fields.find((f) => f.path === path);

		// What the tables fill in stands in for it, as where nobody answered; a list keeps what still fits, and a key, which
		// names a row only whole, does not.
		expect(held('document')).toMatchObject({ value: 'documents.media_blob', pending: true });
		expect(held('search.time')).toMatchObject({ value: '["start","end"]', pending: true });
		expect(held('search.filterable')).toMatchObject({
			value: ['doc_id', 'doc_topic'],
			pending: true,
		});
		expect(held('search.title')).toMatchObject({ value: ['namn'] });
		expect(held('search.caption')).toMatchObject({ value: null });
		expect(form.missing).toEqual([{ path: 'search.key_fields', title: 'Item key' }]);
		expect(form.dropped).toEqual({
			document: ['reels.film'],
			'search.key_fields': ['dropped'],
			'search.title': ['dropped'],
			'search.caption': ['text'],
			'search.filterable': ['dropped'],
			'search.metadata': ['dropped'],
			'search.time': ['start – dropped'],
		});
		// Read rather than changed, a description names what it names.
		expect(describedForm(FILMS, saved).fields).toContainEqual(
			expect.objectContaining({ path: 'search.filterable', value: ['dropped'] }),
		);
		expect(requestBody(FILMS, saved).answers).toEqual({
			search: 'chunks',
			'search.title': ['namn'],
			'search.metadata': [
				{ field: 'score', label: 'Doubt' },
				{ field: 'doc_topic', label: 'Topic' },
			],
		});
	});

	it('counts a part the tables lost as left out until it is answered or emptied, and one made again as none', () => {
		const at = (text: string, ...columns: string[]) => ({ text, columns, made_again: false });
		const faults = {
			'search.time': at('end is not in chunks', 'end'),
			'search.body': at('text is not in chunks', 'text'),
			'atlas.sound': at('x holds text, not numbers', 'x'),
			frames: { ...at('chunk_frames was made again'), made_again: true },
		};
		const before = { search: 'chunks' };
		const lost = (answers: Answers): string[] =>
			Object.keys(stillLost(describeForm(FILMS, answers), describedForm(FILMS, before), faults));

		expect(lost(before)).toEqual(['search.time', 'search.body', 'atlas.sound']);
		expect(lost({ ...before, 'search.body': 'namn' })).toEqual(['search.time', 'atlas.sound']);
		expect(lost({ ...before, 'search.body': null, 'search.time': null })).toEqual(['atlas.sound']);
	});

	it('places the items by two columns named together, and takes the atlas away with either', () => {
		const roles = [
			'search.atlas_x',
			'search.atlas_y',
			'search.atlas_cluster',
			'search.atlas_topics',
		];
		const frames = {
			search: 'chunk_frames',
			'search.key_fields': ['doc_id', 'chunk_id'],
			'search.title': ['namn'],
			'document.title': ['namn'],
		};
		const missing = (answers: Answers) => describeForm(FILMS, answers).missing;

		const across = answer(frames, 'search.atlas_x', 'chunk_id');
		const placed = answer(across, 'search.atlas_y', 'frame_idx');
		const grouped = answer(
			answer(placed, 'search.atlas_cluster', 'chunk_id'),
			'search.atlas_topics',
			['caption'],
		);

		expect(missing(across)).toEqual([{ path: 'search.atlas_y', title: 'Atlas y' }]);
		for (const beside of [
			answer(frames, 'search.atlas_cluster', 'chunk_id'),
			answer(frames, 'search.atlas_topics', ['caption']),
		])
			expect(missing(beside)).toEqual([
				{ path: 'search.atlas_x', title: 'Atlas x' },
				{ path: 'search.atlas_y', title: 'Atlas y' },
			]);
		expect(missing(answer(across, 'search.atlas_y', 'chunk_id'))).toEqual([
			{ path: 'search.atlas_y', title: 'Atlas y, a column other than its x' },
		]);
		expect([missing(frames), missing(placed), missing(grouped)]).toEqual([[], [], []]);
		expect(requestBody(FILMS, answer(grouped, 'search.atlas_x', null)).answers).toMatchObject(
			Object.fromEntries(roles.map((role) => [role, null])),
		);
	});

	it('lists the column a role is filled in with before the others it could be', () => {
		const [frames] = FILMS.search.candidates;
		const named = { ...suggested('frame_idx', 'point-names'), candidates: ['chunk_id'] };
		const form = describeForm(
			v.parse(SuggestionSchema, {
				...FILMS,
				search: suggested({ ...frames, atlas_x: named }, 'every-table'),
			}),
			{},
		);
		const x = form.fields.find((f) => f.path === 'search.atlas_x');

		expect(x?.kind === 'one' && x.options.map(({ label }) => label)).toEqual([
			'frame_idx',
			'chunk_id',
			'Leave it out',
		]);
	});

	it('says once that no atlas fits, and nothing where one is found by its columns’ names', () => {
		const said = (suggestion: typeof FILMS) =>
			describeForm(suggestion, { search: 'chunks' })
				.fields.filter((f) => /^atlas/i.test(f.title) && f.path !== 'search.atlas_topics')
				.map((f) => [f.title, f.state]);

		expect(said(FILMS)).toEqual([['Atlas atlas', 'stated']]);
		expect(said({ ...FILMS, atlas: [] })).toEqual([['Atlas', 'absent']]);
	});

	it('says that no column of the table is a key, and waits for another table of items', () => {
		const chunks = FILMS.search.candidates.find((s) => s.row_table === 'chunks')!;
		const keyless = v.parse(SuggestionSchema, {
			...FILMS,
			search: suggested({ ...chunks, key_fields: ABSENT }, 'every-table'),
		});
		const form = describeForm(keyless, { 'search.title': ['namn'] });

		const key = form.fields.find((f) => f.path === 'search.key_fields');
		expect(key).toMatchObject({
			kind: 'fact',
			state: 'absent',
			text: 'Nothing in the tables fits',
		});
		expect(form.missing).toEqual([{ path: 'search.key_fields', title: 'Item key' }]);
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
