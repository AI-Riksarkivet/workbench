// A dataset's descriptor as a person sets it, in the doors' own shapes: the viewer's suggestion
// (`GET /api/datasets/{id}/descriptor/suggestion`, `workbench.lancekit.suggestion`) and the annotator's
// `GET`, `PUT` and `DELETE /descriptors/{dataset}` (`annotator.api.v1.endpoints.descriptors`, `workbench.lancekit.declaring`):
// the `GET` answers the record a person set and whether the caller may set one, with why not.
//
// The films are the owner's video corpus in miniature, as `tests/films.py` writes it and the viewer suggests it
// (`services/viewer/tests/test_a_dataset_is_suggested_the_descriptor_its_tables_tell.py`, mirrored here field for
// field): documents with a video blob, chunks with a Swedish full-text index, filter indices, a span, an atlas, two
// vectors and a score, and per-chunk frames with a second full-text index. Its suggestion holds every state: stated,
// suggested, asked and absent.
//
// A person's record is kept per person who signs in, so one spec's description is that spec's alone (the real door keeps
// one per dataset, for every reader). The person who signs in as `Reader` may read the films and not write them, and is
// refused as the door refuses (403); the one who signs in as `Partial` writes documents and chunks and only reads
// chunk_frames, so a save naming chunk_frames is refused naming it alone. A stamped dataset is described over its stamp
// (ADR 0048) by the one who signs in as `Curator`, and read by everyone else, who may not write its tables.

import { tableAt } from './table-at';

export const FILMS_ID = 'lake~acme$films';

const col = (name: string, arrow_type: string, extra: Record<string, unknown> = {}) => ({
	name,
	arrow_type,
	nullable: true,
	vector_dim: null,
	is_blob: false,
	...extra,
});
const blob = (name: string) => col(name, 'extension<lance.blob.v2<BlobType>>', { is_blob: true });
const index = (
	name: string,
	index_type: string,
	columns: string[],
	extra: { language?: string; metric?: string } = {},
) => ({ name, index_type, columns, language: null, metric: null, ...extra });

/** The films' tables as the viewer reads them (`workbench.lancekit.introspect.TableInfo`). */
export const FILMS_TABLES = {
	chunk_frames: {
		name: 'chunk_frames',
		row_count: 2,
		...tableAt(2),
		columns: [
			col('doc_id', 'string'),
			col('chunk_id', 'int32'),
			col('frame_idx', 'int32'),
			blob('frame_blob'),
			col('frame_mime', 'string'),
			col('caption', 'string'),
		],
		indexes: [index('caption_idx', 'Inverted', ['caption'], { language: 'English' })],
		primary_key: [],
		embedding_sources: {},
	},
	chunks: {
		name: 'chunks',
		row_count: 4,
		...tableAt(5),
		columns: [
			col('doc_id', 'string'),
			col('chunk_id', 'int32'),
			col('namn', 'string'),
			col('start', 'float'),
			col('end', 'float'),
			col('text', 'string'),
			col('doc_topic', 'string'),
			col('score', 'float'),
			col('text_embedding', 'fixed_size_list<item: float>[2]', { vector_dim: 2 }),
			col('atlas_x', 'float'),
			col('atlas_y', 'float'),
			col('atlas_cluster', 'int32'),
			col('caption_embedding', 'fixed_size_list<item: float>[2]', { vector_dim: 2 }),
		],
		indexes: [
			index('text_idx', 'Inverted', ['text'], { language: 'Swedish' }),
			index('doc_id_idx', 'BTree', ['doc_id']),
			index('doc_topic_idx', 'Bitmap', ['doc_topic']),
			index('text_embedding_idx', 'Vector', ['text_embedding'], { metric: 'cosine' }),
		],
		primary_key: [],
		embedding_sources: { text_embedding: 'text' },
	},
	documents: {
		name: 'documents',
		row_count: 2,
		...tableAt(1),
		columns: [
			col('doc_id', 'string'),
			col('namn', 'string'),
			col('media_mime', 'string'),
			blob('media_blob'),
			blob('thumbnail'),
			col('thumbnail_mime', 'string'),
			col('frame_num', 'int32'),
			col('frame_den', 'int32'),
		],
		indexes: [],
		primary_key: [],
		embedding_sources: {},
	},
};

type Json = Record<string, unknown>;
const stated = (value: unknown, reason: string): Json => ({
	state: 'stated',
	value,
	candidates: [],
	stated_by: 'lance',
	reason,
});
const suggested = (value: unknown, reason: string): Json => ({
	state: 'suggested',
	value,
	candidates: [],
	stated_by: null,
	reason,
});
const asked = (reason: string, ...candidates: unknown[]): Json => ({
	state: 'asked',
	value: null,
	candidates,
	stated_by: null,
	reason,
});
const ABSENT: Json = {
	state: 'absent',
	value: null,
	candidates: [],
	stated_by: null,
	reason: null,
};
/** A role as a pipeline's stamp gives it, filled in. */
const given = (value: unknown): Json =>
	value === null || value === undefined ? ABSENT : suggested(value, 'descriptor');

const MODEL = asked('only-a-person-knows');
/** The films' atlas: the chunks' x, y and cluster, named alike. A descriptor takes every atlas its tables hold, whichever
 *  table's rows are the items, and an atlas feeds the Atlas only while its table is the one in view. */
const FILMS_ATLAS = [
	{ name: 'atlas', table: 'chunks', x: 'atlas_x', y: 'atlas_y', cluster: 'atlas_cluster' },
];
const CHUNKS_SEARCH = {
	row_table: 'chunks',
	fts: stated({ table: 'chunks', column: 'text' }, 'full-text-index'),
	// The indexed columns filled in, any other a filter's equality can be asked of offered beside them.
	filterable: {
		...suggested(['doc_id', 'doc_topic'], 'filter-index'),
		candidates: ['doc_id', 'chunk_id', 'namn', 'doc_topic', 'atlas_cluster'],
	},
	key_fields: asked('id-column-name', 'doc_id', 'chunk_id'),
	doc_key: suggested('doc_id', 'shared-id-column'),
	time: suggested({ start: 'start', end: 'end' }, 'start-end-names'),
	body: suggested('text', 'full-text-column'),
	title: asked('text-columns', 'namn', 'doc_topic'),
	caption: asked('text-columns', 'namn', 'doc_topic'),
	metadata: asked(
		'detail-columns',
		'namn',
		'start',
		'end',
		'doc_topic',
		'score',
		'atlas_x',
		'atlas_y',
		'atlas_cluster',
	),
	alignments: ABSENT,
	// Their atlas is the one found by its columns' three names.
	atlas_x: ABSENT,
	atlas_y: ABSENT,
	atlas_cluster: ABSENT,
	atlas_topics: asked('text-columns', 'namn', 'doc_topic'),
};
const FRAMES_SEARCH = {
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
	atlas_topics: ABSENT,
};

/** The films' suggestion, with the answers of the person who described them when one did. */
function filmsSuggestion(record: PersonDescriptor | null): Json {
	return {
		dataset: FILMS_ID,
		declared_by: record ? 'person' : null,
		document: suggested(
			{
				table: 'documents',
				media_blob: 'media_blob',
				mime: suggested('media_mime', 'mime-column-name'),
				kind: suggested('video', 'mime-sample'),
				thumbnail: suggested('thumbnail', 'thumbnail-name'),
				thumbnail_mime: suggested('thumbnail_mime', 'mime-column-name'),
				time_base: suggested({ num: 'frame_num', den: 'frame_den' }, 'time-base-names'),
				title: asked('text-columns', 'namn'),
				metadata: asked('detail-columns', 'namn'),
			},
			'blob-column',
		),
		search: asked('full-text-tables', FRAMES_SEARCH, CHUNKS_SEARCH),
		atlas: FILMS_ATLAS,
		frames: suggested(framesAt('chunk_frames.frame_blob'), 'frame-index-column'),
		diarization: ABSENT,
		topics: ABSENT,
		graph: ABSENT,
		vectors: [
			{
				table: 'chunks',
				column: 'text_embedding',
				dim: 2,
				metric: 'cosine',
				source: suggested('text', 'embedding-functions-hint'),
				model: MODEL,
			},
			{
				table: 'chunks',
				column: 'caption_embedding',
				dim: 2,
				metric: null,
				source: ABSENT,
				model: MODEL,
			},
		],
		embeddings: asked('vector-columns', 'chunks.text_embedding', 'chunks.caption_embedding'),
		// A float named as a score may be a feature: whether a model wrote it is the person's to say.
		scores: asked('score-column-name', { table: 'chunks', column: 'score', model: MODEL }),
		answers: record ? record.answers : null,
	};
}

/** The frames at `<table>.<column>`, no thumbnail beside them. */
function framesAt(named: string): Json {
	const [table, picture] = named.split('.');
	return { table, picture, thumbnail: ABSENT, thumbnail_mime: ABSENT };
}

/** An atlas of a table's rows, its points grouped by a column or by none. */
interface Space {
	name: string;
	table: string;
	x: string;
	y: string;
	cluster: string | null;
}

/** The declared roles a stamped dataset carries, as far as the suggestion reads them. */
export interface Declared {
	identity: { doc_key?: string; key_fields: readonly string[] };
	document?: {
		table: string;
		media_blob: string;
		mime?: string;
		thumbnail?: string;
		time_base?: { num: string; den: string };
	};
	display?: {
		title?: readonly string[];
		body?: string;
		caption?: string;
		metadata?: readonly { field: string; label: string }[];
	};
	atlas: readonly Space[];
	search?: { row_table: string; fts?: { table: string; column: string } };
	capabilities?: Record<string, string>;
}

/** A stamped dataset's tables, as far as the suggestion offers their columns. */
type Tables = Record<string, { columns: readonly { name: string; arrow_type: string }[] }>;

/** A stamped dataset's suggestion: its stamp's roles filled in, with what its tables offer beside them, and the answers
 *  of the person who described it over the stamp when one did (`suggestion.from_stamp`). */
export function stampedSuggestion(
	dataset: string,
	declared: Declared,
	tables: Tables,
	record: PersonDescriptor | null,
): Json {
	const { document, search, display } = declared;
	/** The atlas of the items' own rows, which the search's roles name; any other is kept or left out whole. */
	const own = declared.atlas.find(({ table }) => table === search?.row_table);
	/** The stamp's columns of `table`, filled in, beside every other text column it holds. */
	const among = (table: string, values: readonly unknown[] | undefined): Json => {
		const candidates = (tables[table]?.columns ?? [])
			.filter((c) => c.arrow_type === 'string')
			.map((c) => c.name);
		return values && values.length > 0
			? { ...suggested(values, 'descriptor'), candidates }
			: asked('text-columns', ...candidates);
	};
	return {
		dataset,
		declared_by: record ? 'person' : 'stamp',
		document: given(
			document && {
				table: document.table,
				media_blob: document.media_blob,
				mime: given(document.mime),
				kind: ABSENT,
				thumbnail: given(document.thumbnail),
				thumbnail_mime: ABSENT,
				time_base: given(document.time_base),
				title: among(document.table, display?.title),
				metadata: ABSENT,
			},
		),
		search: given(
			search && {
				row_table: search.row_table,
				fts: given(search.fts),
				filterable: ABSENT,
				key_fields: among(search.row_table, declared.identity.key_fields),
				doc_key: given(declared.identity.doc_key ?? 'doc_id'),
				time: ABSENT,
				body: given(display?.body),
				title: among(search.row_table, display?.title),
				caption: ABSENT,
				metadata: ABSENT,
				alignments: ABSENT,
				atlas_x: given(own?.x),
				atlas_y: given(own?.y),
				atlas_cluster: given(own?.cluster),
				atlas_topics: ABSENT,
			},
		),
		atlas: declared.atlas
			.filter((space) => space !== own)
			.map(({ name, table, x, y, cluster }) => ({ name, table, x, y, cluster })),
		frames: given(declared.capabilities?.frames && framesAt(declared.capabilities.frames)),
		diarization: given(declared.capabilities?.diarization),
		topics: given(declared.capabilities?.topics),
		graph: ABSENT,
		vectors: [],
		embeddings: ABSENT,
		scores: ABSENT,
		answers: record ? record.answers : null,
	};
}

/** The record the annotator keeps (`workbench.descriptors.PersonDescriptor`). */
interface PersonDescriptor {
	dataset: string;
	source: string;
	answers: Record<string, unknown>;
	declared: Json;
	tables: Record<string, string | null>;
	set_by: string;
	set_at: string;
	revision: number;
}

const records = new Map<string, PersonDescriptor>();
/** The people signed in as `Heir` whose dead record (one naming a table that no longer exists, set by someone else) is
 *  not cleared yet: the door tells them, who may write what remains, that it is dead. */
const deadCleared = new Set<string>();
const hasDead = (who: { sub: string; name: string | undefined }): boolean =>
	who.name === 'Heir' && !deadCleared.has(who.sub) && !records.has(who.sub);
/** The records' one sequence (`descriptor_revisions`): a save's revision, and a clear's own. */
let revisions = 0;
/** Each person's latest save or clear, by its revision. */
const latest = new Map<string, number>();
/** What the mock viewer serves each person: the record it read last, and the revision that read knew. Like the real one
 *  it serves what it holds until a read names a newer revision (`?descriptor_revision=`, which the app sends after a
 *  save or a clear); it never rereads on its own clock here, so an app that does not name the revision sees no change. */
const served = new Map<string, { record: PersonDescriptor | null; revision: number }>();

/** A person's records, a dataset each: the films' by the person alone, a stamped dataset's by both. */
const recordKey = (sub: string, dataset: string): string =>
	dataset === FILMS_ID ? sub : `${sub} ${dataset}`;

/** The record of `dataset`, the films' unless named, as the mock viewer serves it to `who` on the read `url`. */
export function viewerRecord(who: string, url: URL, dataset = FILMS_ID): PersonDescriptor | null {
	const sub = recordKey(who, dataset);
	const named = Number(url.searchParams.get('descriptor_revision') ?? 0);
	const held = served.get(sub);
	if (held === undefined || named > held.revision) {
		const now = { record: records.get(sub) ?? null, revision: latest.get(sub) ?? 0 };
		served.set(sub, now);
		return now.record;
	}
	return held.record;
}

/** What applies to a stamped dataset for `sub` (ADR 0048): the description they set over its stamp, and the roles the
 *  two differ in, or the stamp. */
export function applying<T extends Declared>(
	sub: string,
	url: URL,
	dataset: string,
	stamp: T,
): { declared: T; by: 'person' | 'stamp'; record: PersonDescriptor | null; differs: string[] } {
	const record = viewerRecord(sub, url, dataset);
	if (record === null) return { declared: stamp, by: 'stamp', record, differs: [] };
	const declared = record.declared as unknown as T;
	const differs = [
		['search.key_fields', declared.identity.key_fields, stamp.identity.key_fields],
		['search.title', declared.display?.title, stamp.display?.title],
		['search.body', declared.display?.body, stamp.display?.body],
	].flatMap(([path, a, b]) => (JSON.stringify(a) === JSON.stringify(b) ? [] : [path as string]));
	return { declared, by: 'person', record, differs };
}

/** `stamp` with the roles the specs answer of a stamped dataset answered (`declaring.declare` over a base). */
function overriding(stamp: Declared, answers: Record<string, unknown>): Json {
	const titles = [answers['document.title'], answers['search.title']];
	const held = stamp.display?.title ?? [];
	const title = titles.some((t) => t !== undefined)
		? [...new Set(titles.flatMap((t) => (t ?? held) as string[]))]
		: held;
	return {
		...stamp,
		identity: {
			...stamp.identity,
			key_fields: answers['search.key_fields'] ?? stamp.identity.key_fields,
		},
		display: { ...stamp.display, title },
	};
}

/** The descriptor the films' record declares, for the descriptor door the media view reads. */
export function filmsDeclared(record: PersonDescriptor): Json {
	return record.declared;
}

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A domain error's problem body (`workbench.exceptions._problem`). */
const problem = (status: number, title: string, type: string, detail: string, extra: Json = {}) =>
	new Response(JSON.stringify({ type: `about:blank#${type}`, title, status, detail, ...extra }), {
		status,
		headers: { 'content-type': 'application/problem+json' },
	});

const repr = (value: string): string => `'${value}'`;

/** `declaring.AnswerRefused`: a 422 whose `choice` names the answer refused. */
const refused = (choice: string, why: string): Response =>
	problem(422, 'Unprocessable Content', 'answer-refused', `${choice}: ${why}`, { choice });

const CHOICES = new Set([
	'document',
	'document.kind',
	'document.mime',
	'document.thumbnail',
	'document.thumbnail_mime',
	'document.time_base',
	'document.title',
	'document.metadata',
	'search',
	'search.fts',
	'search.filterable',
	'search.key_fields',
	'search.doc_key',
	'search.time',
	'search.body',
	'search.title',
	'search.caption',
	'search.metadata',
	'search.alignments',
	'search.atlas_x',
	'search.atlas_y',
	'search.atlas_cluster',
	'search.atlas_topics',
	'frames',
	'frames.thumbnail',
	'frames.thumbnail_mime',
	'diarization',
	'topics',
	'graph',
	'embeddings',
	'scores',
	'scores.model',
	'vectors.chunks.text_embedding.model',
	'vectors.chunks.caption_embedding.model',
]);

/** The films' answers judged as `declaring.declare` judges them, as far as the specs answer: a refusal, or the
 *  descriptor they give. */
function declare(answers: Record<string, unknown>): Response | Json {
	const stray = Object.keys(answers)
		.filter((path) => !CHOICES.has(path))
		.sort();
	if (stray[0]) return refused(stray[0], 'names no choice');
	const row = answers.search;
	const option = row === 'chunks' ? CHUNKS_SEARCH : row === 'chunk_frames' ? FRAMES_SEARCH : null;
	if (row !== undefined && option === null)
		return refused('search', `${repr(String(row))} is not among its candidates`);
	if (option === null) return refused('search', 'name the table whose rows are the items');
	if ('search.fts' in answers)
		return refused('search.fts', "stated by Lance, not a person's to answer");
	const keys = answers['search.key_fields'];
	if (!Array.isArray(keys) || keys.length === 0)
		return refused('search.key_fields', "name the columns that make a row's key");
	const scores = answers.scores;
	if (scores !== undefined && scores !== null && scores !== 'chunks.score')
		return refused('scores', `${repr(String(scores))} is not among its candidates`);
	if (scores === undefined && 'scores.model' in answers)
		return refused('scores.model', 'no score column is chosen');
	if (scores === 'chunks.score') {
		const model = answers['scores.model'];
		if (typeof model !== 'string' || model.trim() === '')
			return refused('scores.model', 'a score column names the model that wrote it');
		if (model.length > 256)
			return refused('scores.model', 'names the model in at most 256 characters');
	}
	const compared = answers.embeddings;
	if (typeof compared === 'string') {
		const named = answers[`vectors.${compared}.model`];
		if (typeof named !== 'string' || named.trim() === '')
			return refused(
				`vectors.${compared}.model`,
				'the vectors rows are compared by name the model that made them',
			);
	}
	const [x, y, cluster] = ['x', 'y', 'cluster'].map((of) => answers[`search.atlas_${of}`] ?? null);
	if (x !== null && y === null)
		return refused(
			'search.atlas_y',
			"name the column of a point's y beside its x, or leave both out",
		);
	const time = answers['search.time'];
	const rate = answers['document.time_base'];
	return {
		identity: {
			key_fields: keys,
			doc_key: 'doc_id',
			doc_key_pattern: '^[^\\x00-\\x1f\\x7f]{1,1024}$',
		},
		document: {
			table: 'documents',
			media_blob: 'media_blob',
			kind: 'video',
			mime: 'media_mime',
			thumbnail: 'thumbnail',
			thumbnail_mime: 'thumbnail_mime',
			time_base:
				rate === null
					? null
					: Array.isArray(rate)
						? { num: rate[0], den: rate[1] }
						: { num: 'frame_num', den: 'frame_den' },
		},
		time:
			time === null
				? null
				: Array.isArray(time)
					? { start: time[0], end: time[1] }
					: option.row_table === 'chunks'
						? { start: 'start', end: 'end' }
						: null,
		display: {
			title: answers['search.title'] ?? [],
			body: option.row_table === 'chunks' ? 'text' : 'caption',
			caption: null,
			metadata: answers['search.metadata'] ?? [],
		},
		searches: [
			{
				row_table: option.row_table,
				fts: (option.fts as Json).value,
				filterable: answers['search.filterable'] ?? (option.filterable as Json).value ?? [],
			},
		],
		atlas: [
			...FILMS_ATLAS,
			...(x === null
				? []
				: [{ name: option.row_table, table: option.row_table, x, y, cluster, channels: [] }]),
		],
		search: { row_table: option.row_table, fts: (option.fts as Json).value },
		capabilities: {},
		graph: answers.graph ?? null,
	};
}

/** The suggestion door's answer for `dataset` on the read `url`, or null when the mock answers it elsewhere. */
export function suggestionOf(sub: string, dataset: string, url: URL): Json | null {
	return dataset === FILMS_ID ? filmsSuggestion(viewerRecord(sub, url)) : null;
}

/** Answer one call to the annotator's `/descriptors` doors, or null when the path is not one of them. */
export async function descriptorsDoor(
	req: Request,
	url: URL,
	who: { sub: string; name: string | undefined },
	stampOf: (dataset: string) => Declared | null,
	record: (status: number) => void,
): Promise<Response | null> {
	const path = /^\/descriptors\/([^/]+)$/.exec(url.pathname);
	if (!path || !['GET', 'PUT', 'DELETE'].includes(req.method)) return null;
	const dataset = decodeURIComponent(path[1] ?? '');
	const answer = (response: Response): Response => {
		record(response.status);
		return response;
	};
	const stamp = stampOf(dataset);
	const tables = ['chunk_frames', 'chunks', 'documents'];
	const mayNot = `only someone who may write every table the description names may change it, and you may not write ${tables.join(', ')}`;
	/** Which of the films' tables `who` may write, as the standing answers it. */
	const writable = Object.fromEntries(
		tables.map((t) => [
			t,
			who.name !== 'Reader' && !(who.name === 'Partial' && t === 'chunk_frames'),
		]),
	);
	const partial = (named: string[]): string =>
		`only someone who may write every table the description names may change it, and you may not write ${named.join(', ')}`;
	if (req.method === 'GET') {
		if (stamp !== null) {
			const may = who.name === 'Curator';
			const held = records.get(recordKey(who.sub, dataset));
			const names = [stamp.document?.table, stamp.search?.row_table].filter((t) => t !== undefined);
			return answer(
				json({
					record: held
						? {
								set_by: who.name ?? held.set_by,
								set_at: held.set_at,
								revision: held.revision,
								answers: held.answers,
								dead: false,
							}
						: null,
					may_set: may,
					refusal: may ? null : partial(names),
					may_clear: may && held !== undefined,
					writable: Object.fromEntries(names.map((t) => [t, may])),
				}),
			);
		}
		// Every other plain dataset is in a source the workbench decides for, read-only to everyone the specs sign in.
		if (dataset !== FILMS_ID) {
			const source = dataset.split('~')[0] ?? dataset;
			const refusal = `only an administrator of an organisation that reads source ${repr(source)} may describe its datasets`;
			return answer(
				json({ record: null, may_set: false, refusal, may_clear: false, writable: {} }),
			);
		}
		if (hasDead(who))
			return answer(
				json({
					record: {
						set_by: 'Ada',
						set_at: '2026-11-29T10:00:00Z',
						revision: 1,
						answers: {
							search: 'chunks',
							'search.key_fields': ['doc_id', 'chunk_id'],
							'search.title': ['namn'],
							// Of the table that no longer exists.
							frames: 'stills.frame_blob',
						},
						dead: true,
					},
					may_set: true,
					refusal: null,
					may_clear: true,
					writable,
				}),
			);
		const held = records.get(who.sub);
		const view = held
			? {
					set_by: who.name ?? held.set_by,
					set_at: held.set_at,
					revision: held.revision,
					answers: held.answers,
					dead: false,
				}
			: null;
		const reader = who.name === 'Reader';
		return answer(
			json({
				record: view,
				may_set: !reader,
				refusal: reader ? mayNot : null,
				may_clear: view !== null && !reader,
				writable,
			}),
		);
	}
	if (stamp !== null) {
		if (who.name !== 'Curator')
			return answer(problem(403, 'Forbidden', 'forbiddenerror', partial(Object.keys(stamp))));
		const key = recordKey(who.sub, dataset);
		revisions += 1;
		latest.set(key, revisions);
		if (req.method === 'DELETE') {
			records.delete(key);
			return answer(json({ revision: revisions }));
		}
		const { answers = {} } = (await req.json()) as { answers?: Record<string, unknown> };
		const set_at = new Date().toISOString();
		records.set(key, {
			dataset,
			source: 'lake',
			answers,
			declared: overriding(stamp, answers),
			tables: {},
			set_by: who.sub,
			set_at,
			revision: revisions,
		});
		return answer(json({ set_by: who.name, set_at, revision: revisions, answers, dead: false }));
	}
	if (dataset !== FILMS_ID)
		return answer(problem(404, 'Not Found', 'notfounderror', `unknown dataset ${repr(dataset)}`));
	const writeRefused = (): Response => problem(403, 'Forbidden', 'forbiddenerror', mayNot);
	if (req.method === 'DELETE') {
		if (hasDead(who)) {
			deadCleared.add(who.sub);
			revisions += 1;
			latest.set(who.sub, revisions);
			return answer(json({ revision: revisions }));
		}
		if (!records.has(who.sub))
			return answer(
				problem(
					404,
					'Not Found',
					'notfounderror',
					`no description a person set applies to dataset ${repr(dataset)}`,
				),
			);
		if (who.name === 'Reader') return answer(writeRefused());
		records.delete(who.sub);
		revisions += 1;
		latest.set(who.sub, revisions);
		return answer(json({ revision: revisions }));
	}
	const body = (await req.json()) as { answers?: Record<string, unknown> };
	const declared = declare(body.answers ?? {});
	if (declared instanceof Response) return answer(declared);
	if (who.name === 'Reader') return answer(writeRefused());
	// The frames are named unless the answers leave them out, and the row table is the one answered.
	const answered = body.answers ?? {};
	const named = [
		answered.search === 'chunk_frames' || answered.frames !== null ? 'chunk_frames' : null,
	];
	const refusedHere = named.filter((t): t is string => t !== null && writable[t] === false);
	if (refusedHere.length > 0)
		return answer(problem(403, 'Forbidden', 'forbiddenerror', partial(refusedHere)));
	revisions += 1;
	latest.set(who.sub, revisions);
	const saved: PersonDescriptor = {
		dataset,
		source: 'lake',
		answers: body.answers ?? {},
		declared,
		tables: Object.fromEntries(tables.map((t) => [t, `${t}-1`])),
		set_by: who.sub,
		set_at: new Date().toISOString(),
		revision: revisions,
	};
	records.set(who.sub, saved);
	const view = {
		set_by: who.name ?? who.sub,
		set_at: saved.set_at,
		revision: saved.revision,
		answers: saved.answers,
		dead: false,
	};
	return answer(json(view));
}
