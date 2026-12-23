/**
 * Typed client for the schema-agnostic FastAPI backend.
 *
 * A control answer (a descriptor, a status, a tree) is JSON, validated here so backend drift surfaces as
 * a clean error. A data answer (hits, a page of rows, a document's rows, the graph) is Arrow IPC with the
 * table's own column types (`docs/design/data-path.md` §5), read into columns by `./arrow.ts`; nothing
 * here names a corpus's columns. Per-row field access goes through the {@link DatasetView} (see
 * `$lib/descriptor`), which every renderer reads instead of hardcoding fields.
 */

import { DataType, Table, type Vector } from 'apache-arrow';
import * as v from 'valibot';

import { cellValue, Rows } from './arrow';
import { store, type Entry } from './store';
import { chunksOf, overlaps, readAllChunks, type Box, type ChunkRef } from './chunks';

import { apiFetch, apiUrl, type Fetcher } from './base';
import {
	activeTable,
	activeView,
	AlignmentSchema,
	type Alignment,
	type DatasetView,
	type Row,
	type SearchMode,
} from './descriptor';

export type { Alignment, Row, SearchMode } from './descriptor';
export { activeView, alignmentsOf, registerView, relevanceOf, viewForHit } from './descriptor';
export { cellValue, Rows } from './arrow';
export { ChunkReader, overlaps, type Box, type ChunkRef } from './chunks';
export { apiUrl, setTransport, type Fetcher, type Transport } from './base';

/** A search or browse result row, as a list builds it from the answer's columns. Field access goes through
 *  the active {@link DatasetView}. */
export type Hit = Row;

// Relevance normalization lives in descriptor.ts beside the schema (#96) — one rule, one constant.

// ─────────────────────────────────────────────────────────────────────
// Search request shape
// ─────────────────────────────────────────────────────────────────────

// Optional fields are written `T | undefined` (exactOptionalPropertyTypes).
export interface SearchSpec {
	q: string;
	n?: number | undefined;
	mode?: SearchMode | undefined;
	rerank?: boolean | undefined;
	rerankN?: number | undefined;
	fuzziness?: (0 | 1 | 2) | undefined;
	phrase?: boolean | undefined;
	/** Hybrid weight ∈ [0,1]: 0 = pure FTS, 1 = pure vector. Undefined = RRF. */
	weight?: number | undefined;
	qVec?: string | undefined;
	where?: string | undefined;
	prefilter?: boolean | undefined;
	/** Structured metadata filters keyed by descriptor filterable field name. */
	filters?: Record<string, string> | undefined;
	/** Topic browse token — matches the dataset's topic layers server-side. */
	topic?: string | undefined;
	/** WHICH of the corpus's declared searchable tables to search; undefined = its default.
	 *
	 *  Part of what is being searched, not a filter on it. Without this the picker would relabel and
	 *  re-gate the sidebar while the request still went to the default table — the UI and the rows
	 *  would disagree, silently. */
	table?: string | undefined;
	image?: File | null | undefined;
	/** Non-default dataset id; omitted for the default DB. */
	dataset?: string | undefined;
}

// ─────────────────────────────────────────────────────────────────────
// Fetch wrappers
// ─────────────────────────────────────────────────────────────────────

export class ApiError extends Error {
	constructor(
		public readonly status: number,
		public readonly detail: string,
	) {
		super(`api ${status}: ${detail}`);
		this.name = 'ApiError';
	}
}

// RFC 9457 problem+json: DomainError → { detail, title }; FastAPI 422 →
// { title, errors:[...] } with no string `detail`. Parse both keys.
const ProblemSchema = v.object({ detail: v.optional(v.string()), title: v.optional(v.string()) });

/** Which service a path belongs to: search's door, else the viewer, which owns the rest. The media plane
 *  fans out to more than one service, so a bare "502 Bad Gateway" tells an operator nothing — it does not
 *  even say which one to go look at.
 *
 *  Seen for real: a page rendered `api 502: Bad Gateway` with a Retry button and no documents, and the
 *  cause was the VIEWER being OOM-killed while serving thumbnails. Nothing in the message pointed there.
 *  Derived from the request path rather than threaded through every call site, because the path is
 *  already on the Response. Every path this client asks is the viewer's or search's, so defaulting to the
 *  viewer names a newly added viewer path correctly without touching this function. */
export function upstreamFor(path: string): string | null {
	if (!path.startsWith('/api/')) return null;
	if (path.startsWith('/api/search')) return 'search';
	return 'viewer';
}

/** 502/503/504 from a reverse proxy carry no problem+json body — the upstream never answered, so there
 *  is nothing to parse and `statusText` is all that is left ("Bad Gateway"). That is the one case where
 *  naming the service is the whole value of the message. */
const GATEWAY_STATUSES = new Set([502, 503, 504]);

async function apiErrorFrom(r: Response): Promise<ApiError> {
	const body: unknown = await r.json().catch(() => null);
	const parsed = v.safeParse(ProblemSchema, body);
	const fromBody = parsed.success ? (parsed.output.detail ?? parsed.output.title) : undefined;
	if (!fromBody && GATEWAY_STATUSES.has(r.status)) {
		let path = '';
		try {
			path = new URL(r.url).pathname;
		} catch {
			path = r.url; // a relative or malformed url: still better in the message than nothing
		}
		const service = upstreamFor(path);
		return new ApiError(
			r.status,
			service
				? `the ${service} service did not respond (${r.statusText || r.status} at ${path})`
				: `upstream did not respond (${r.statusText || r.status} at ${path})`,
		);
	}
	return new ApiError(r.status, fromBody || r.statusText || `HTTP ${r.status}`);
}

async function asJson<T>(r: Response, schema: v.GenericSchema<T>): Promise<T> {
	if (!r.ok) throw await apiErrorFrom(r);
	return v.parse(schema, await r.json());
}

/**
 * A data answer (`docs/design/data-path.md` §5) as an entry of the page's store (`./store.ts`, §7), or the service's
 * refusal as an {@link ApiError}. Its address is the URL asked, and a POST's body; its version the answer's `ETag`, so
 * an answer the service says is unchanged is the entry already held, decoded once.
 */
async function answerOf(kind: string, r: Response, url: string, body?: string): Promise<Entry> {
	if (!r.ok) throw await apiErrorFrom(r);
	const address = body === undefined ? url : `${url} ${body}`;
	return store.admit(kind, address, r.headers.get('etag'), new Uint8Array(await r.arrayBuffer()));
}

/** One part of a several-table answer; a door that answered without it broke its contract. */
function partOf(entry: Entry, name: string, door: string): Rows {
	const found = entry.part(name);
	if (!found) throw new ApiError(502, `malformed ${door} answer: no part ${name}`);
	return found;
}

/** Whether a graph answer says its graph is built: `built` in any part's metadata (a door may write it on each). */
function builtOf(entry: Entry): boolean {
	return [...entry.parts.values()].some((rows) => rows.meta('built') === 'true');
}

/** A metadata value the door writes as JSON, read against `schema`; a value that does not hold is contract drift. */
function metaOf<T>(rows: Rows, key: string, schema: v.GenericSchema<T>, door: string): T {
	const parsed = v.safeParse(schema, rows.metaJson(key));
	if (!parsed.success)
		throw new ApiError(502, `malformed ${door} answer: ${key} ${v.summarize(parsed.issues)}`);
	return parsed.output;
}

/** Where a search looks: the dataset and its searchable table, the spec's own or else the ones the page has open. Always
 *  the address's, whichever shape carries the rest: the door reads it there, and the app's transport names the versions
 *  the page reads at beside the dataset it finds there, as it does for every read. */
function placeOf(spec: SearchSpec): URLSearchParams {
	const place = new URLSearchParams();
	const dataset = spec.dataset || activeView().datasetParam();
	if (dataset) place.append('dataset', dataset);
	const table = spec.table ?? activeTable();
	if (table) place.append('table', table);
	return place;
}

/** What a search asks for there, for the address or for the form that carries a picture. */
function askOf(spec: SearchSpec): [name: string, value: string][] {
	const ask: [string, string][] = [
		['q', spec.q],
		['n', String(spec.n ?? 30)],
		['mode', spec.mode ?? 'fts'],
	];
	if (spec.fuzziness) ask.push(['fuzziness', String(spec.fuzziness)]);
	if (spec.phrase) ask.push(['phrase', 'true']);
	if (spec.rerank) ask.push(['rerank', 'true']);
	if (spec.rerank && spec.rerankN !== undefined) ask.push(['rerank_n', String(spec.rerankN)]);
	if (spec.weight !== undefined) ask.push(['weight', String(spec.weight)]);
	if (spec.qVec) ask.push(['q_vec', spec.qVec]);
	if (spec.where) ask.push(['where', spec.where]);
	if (spec.prefilter === false) ask.push(['prefilter', 'false']);
	// Descriptor-declared filterable fields, marshalled by their own names.
	for (const [field, value] of Object.entries(spec.filters ?? {})) {
		if (value) ask.push([field, value]);
	}
	if (spec.topic) ask.push(['topic', spec.topic]);
	return ask;
}

/** Run a search. POST + multipart when an image is attached; GET otherwise. The answer is one Arrow IPC
 *  stream of hits in both shapes, with the row table's own column types. */
export async function search(spec: SearchSpec, fetcher: Fetcher = apiFetch): Promise<Rows> {
	const params = placeOf(spec);

	if (spec.image) {
		const form = new FormData();
		form.append('image', spec.image);
		for (const [name, value] of askOf(spec)) form.append(name, value);
		const url = apiUrl(`/api/search?${params}`);
		// A file is no address: each image search is an answer of its own.
		const r = await fetcher(url, { method: 'POST', body: form });
		return (await answerOf('search', r, url, `image#${Date.now()}`)).rows;
	}

	for (const [name, value] of askOf(spec)) params.append(name, value);
	const url = apiUrl(`/api/search?${params}`);
	return (await answerOf('search', await fetcher(url), url)).rows;
}

/** `?dataset=` suffix for a bare GET URL (empty for the default dataset). */
function datasetSuffix(): string {
	const ds = activeView().datasetParam();
	return ds ? `?dataset=${encodeURIComponent(ds)}` : '';
}

const ChunkAlignmentsSchema = v.object({ alignments: v.array(AlignmentSchema) });

/** Per-word alignments for one row, fetched on demand when opened in the player.
 *  Search results ship `alignments: []` (the timing blob dominates the payload).
 *  Path arity follows the dataset's identity key fields. */
export async function getChunkAlignments(
	keys: (string | number)[],
	fetcher: Fetcher = apiFetch,
): Promise<Alignment[]> {
	const path = keys.map((k) => encodeURIComponent(String(k))).join('/');
	const r = await fetcher(apiUrl(`/api/chunk-alignments/${path}${datasetSuffix()}`));
	const data = await asJson(r, ChunkAlignmentsSchema);
	return data.alignments;
}

/** A document's rows, ordered by its declared start (`doc_id` in the answer's metadata). */
export interface DocChunks {
	doc_id: string;
	rows: Rows;
}

/** A document's rows, found then fetched (`docs/design/data-path.md` §8): the manifest at `/api/doc-chunks/{doc}`, then
 *  every chunk it lists, within the page's in-flight bytes, put together in the manifest's order (by the time each
 *  chunk starts; each chunk's rows ordered by their declared start). Lazy-fetched when a row opens so playback past the
 *  selected chunk still has its aligned track; re-opening a row of the same document is the entries the store holds.
 *  `dataset` names the dataset, the active one where none is given. */
export async function getDocChunks(
	docId: string,
	fetcher: Fetcher = apiFetch,
	dataset?: string,
): Promise<DocChunks> {
	const ds = dataset ?? activeView().datasetParam();
	const query = ds ? `?dataset=${encodeURIComponent(ds)}` : '';
	const base = `/api/doc-chunks/${encodeURIComponent(docId)}`;
	const url = apiUrl(`${base}${query}`);
	const manifest = await answerOf('doc-rows-manifest', await fetcher(url), url);
	const chunks = chunksOf(manifest.rows);
	const { entries, release } = await readAllChunks(
		'doc-rows-chunk',
		chunks,
		async (ref, signal) => {
			const where = new URLSearchParams({
				...(ds ? { dataset: ds } : {}),
				fragment: String(ref.fragment),
				start: String(ref.start),
				end: String(ref.end),
			});
			const r = await fetcher(apiUrl(`${base}/${ref.id}?${where}`), { signal });
			if (!r.ok) throw await apiErrorFrom(r);
			return new Uint8Array(await r.arrayBuffer());
		},
	);
	// The rows are views onto the chunks' bodies, kept with the manifest's entry: the chunks are let go as the manifest is.
	const unlisten = store.listen(({ gone }) => {
		if (gone !== manifest) return;
		release();
		unlisten();
	});
	return manifest.derive('doc-chunks', (e) => ({
		doc_id: e.rows.meta('doc_id') ?? docId,
		rows: joinedRows(entries.map((entry) => entry.rows)),
	}));
}

/** Rows of several answers of one schema as one, their batches unchanged (no row is copied). */
function joinedRows(parts: Rows[]): Rows {
	const tables = parts
		.map((rows) => rows.table)
		.filter((table) => table.numRows > 0 || parts.length === 1);
	if (tables.length === 0) return Rows.empty();
	return new Rows(
		new Table(
			tables[0]!.schema,
			tables.flatMap((table) => table.batches),
		),
	);
}

// ── Diarization (Speakers tab, capability-gated) ────────────────────────────
/** A document's speaker turns as columns, ordered by start: one entry per turn in each. */
export interface DiarTurns {
	length: number;
	speaker: readonly string[];
	start: Float64Array;
	end: Float64Array;
}

export interface DiarizationResponse {
	built: boolean;
	doc_id: string;
	turns: DiarTurns;
	/** The distinct speakers, sorted. */
	speakers: string[];
}

/** The turns table's column naming each turn's speaker. */
const SPEAKER = 'speaker_label';

/** No turns at all. */
export const NO_TURNS: DiarTurns = {
	length: 0,
	speaker: [],
	start: new Float64Array(),
	end: new Float64Array(),
};

/** The turns of a diarization answer, read from the turns table's own columns (`speaker_label`, `start`, `end`);
 *  none where the answer holds no columns (a diarization not built). */
export function turnsOf(rows: Rows): DiarTurns {
	if (rows.length === 0 || !rows.has(SPEAKER)) return NO_TURNS;
	return {
		length: rows.length,
		speaker: rows.texts(SPEAKER).map((s) => s ?? ''),
		start: rows.numbers('start'),
		end: rows.numbers('end'),
	};
}

export async function getDiarization(
	docId: string,
	fetcher: Fetcher = apiFetch,
): Promise<DiarizationResponse> {
	const url = apiUrl(`/api/diarization/${encodeURIComponent(docId)}${datasetSuffix()}`);
	const entry = await answerOf('diarization', await fetcher(url), url);
	return entry.derive('diarization', ({ rows }) => {
		const turns = turnsOf(rows);
		return {
			built: rows.meta('built') === 'true',
			doc_id: rows.meta('doc_id') ?? docId,
			turns,
			speakers: [...new Set(turns.speaker)].sort(),
		};
	});
}

// ── Health ──────────────────────────────────────────────────────────────
// Whether each encoder answered, and nothing else: the probe answers anyone, so it names no address and no error.
const PingSchema = v.object({ ok: v.boolean() });
// `db` is NULLISH by contract, not defensively: /api/health is the plane's liveness probe and answers 200
// with `db: null` + `db_error` when no corpus dataset resolves (the chart's default emptyDir corpus
// volume). Before that it 404'd, which every media/annotator page load logged to the console and the badge
// reported as "backend unreachable" — see services/viewer/api/v1/endpoints/system.py.
const HealthSchema = v.object({
	db: v.nullish(
		v.object({
			path: v.string(),
			tables: v.array(v.string()),
			chunks: v.number(),
			documents: v.number(),
		}),
	),
	db_error: v.nullish(v.string()),
	embed: PingSchema,
	rerank: PingSchema,
});
export type Health = v.InferOutput<typeof HealthSchema>;

export async function getHealth(fetcher: Fetcher = apiFetch): Promise<Health> {
	const r = await fetcher(apiUrl('/api/health'));
	return asJson(r, HealthSchema);
}

// ── Documents gallery and a dataset's rows (corpus fields read via the view) ──────
export type Document = Row;

/** Where a page of a listing stands (the answer's `page` metadata). */
const ListingPageSchema = v.object({
	total: v.pipe(v.number(), v.integer()),
	page: v.pipe(v.number(), v.integer()),
	page_size: v.optional(v.pipe(v.number(), v.integer())),
	pages: v.optional(v.pipe(v.number(), v.integer())),
	has_next: v.optional(v.boolean()),
	has_prev: v.optional(v.boolean()),
});

/** One page of a listing: where it stands, and its rows as columns. */
export interface ListingPage {
	total: number;
	page: number;
	rows: Rows;
}

/** A page of a listing, an entry of the store under `kind` (what the answer is, as every entry names it), its metadata
 *  read as `door` answers it. */
async function listingOf(
	fetcher: Fetcher,
	url: string,
	kind: string,
	door: string,
): Promise<ListingPage> {
	const entry = await answerOf(kind, await fetcher(url), url);
	return entry.derive('listing', ({ rows }) => {
		const page = metaOf(rows, 'page', ListingPageSchema, door);
		return { total: page.total, page: page.page, rows };
	});
}

export type DocumentsResponse = ListingPage;

export async function listDocuments(
	page = 1,
	perPage = 24,
	fetcher: Fetcher = apiFetch,
): Promise<DocumentsResponse> {
	const suffix = activeView().datasetParam();
	const ds = suffix ? `&dataset=${encodeURIComponent(suffix)}` : '';
	return listingOf(
		fetcher,
		apiUrl(`/api/documents?page=${page}&per_page=${perPage}${ds}`),
		'documents',
		'/api/documents',
	);
}

/** One document's display fields by its key, as the gallery lists it: what names an item opened from a link, which
 *  carries its key alone. */
export async function getDocument(docId: string, fetcher: Fetcher = apiFetch): Promise<Document> {
	const suffix = activeView().datasetParam();
	const ds = suffix ? `?dataset=${encodeURIComponent(suffix)}` : '';
	const url = apiUrl(`/api/documents/${encodeURIComponent(docId)}${ds}`);
	const entry = await answerOf('document', await fetcher(url), url);
	if (entry.rows.length === 0) throw new ApiError(404, `no document ${docId}`);
	return entry.derive('document', ({ rows }) => rows.row(0));
}

export type RowsPage = ListingPage;

/** One page of the active dataset's declared row table, each row in a search hit's shape (`GET /api/rows`). */
export async function listRows(
	page = 1,
	perPage = 24,
	fetcher: Fetcher = apiFetch,
): Promise<RowsPage> {
	const suffix = activeView().datasetParam();
	const ds = suffix ? `&dataset=${encodeURIComponent(suffix)}` : '';
	return listingOf(
		fetcher,
		apiUrl(`/api/rows?page=${page}&per_page=${perPage}${ds}`),
		'rows',
		'/api/rows',
	);
}

/** How an item's neighbours were found (`viewer.services.neighbours.Compared`). */
const ComparedSchema = v.object({
	/** `<table>.<column>`, and the model that made the vectors, as the dataset declares them. */
	vectors: v.nullable(v.string()),
	model: v.nullable(v.string()),
	/** What each row's `_distance` is: `cosine`, `l2` or `dot`. */
	metric: v.nullable(v.string()),
	/** Whether a vector index ranked them; else every vector was compared. */
	indexed: v.boolean(),
	/** Why there is nothing to list, where the dataset or the item has nothing to compare by. */
	why: v.nullable(v.string()),
});
export type Compared = v.InferOutput<typeof ComparedSchema>;

/** The items nearest one, nearest first, each in a search hit's shape with its `_distance`. */
export interface NeighboursAnswer {
	rows: Rows;
	compared: Compared;
}

/** The at most `n` items of the active dataset nearest the one `key` names, in the descriptor's key-field order
 *  (`GET /api/neighbours`). */
export async function listNeighbours(
	key: readonly string[],
	n: number,
	fetcher: Fetcher = apiFetch,
): Promise<NeighboursAnswer> {
	const params = new URLSearchParams({ n: String(n) });
	for (const value of key) params.append('key', value);
	const dataset = activeView().datasetParam();
	if (dataset) params.set('dataset', dataset);
	const url = apiUrl(`/api/neighbours?${params}`);
	const entry = await answerOf('neighbours', await fetcher(url), url);
	return entry.derive('neighbours', ({ rows }) => ({
		rows,
		compared: metaOf(rows, 'neighbours', ComparedSchema, '/api/neighbours'),
	}));
}

// ── Filterable columns ───────────────────────────────────────────────────
const ColumnSchema = v.object({
	name: v.string(),
	/** What the column holds, `time` a time of day: a value it is compared with is typed and written by it. */
	type: v.picklist(['text', 'number', 'boolean', 'date', 'timestamp', 'time']),
});
export type ColumnInfo = v.InferOutput<typeof ColumnSchema>;

export async function listColumns(fetcher: Fetcher = apiFetch): Promise<ColumnInfo[]> {
	const r = await fetcher(apiUrl(`/api/columns${datasetSuffix()}`));
	return asJson(r, v.array(ColumnSchema));
}

// ── Descriptor + dataset discovery ──────────────────────────────────────────
import {
	DatasetDescriptorSchema,
	DatasetsResponseSchema,
	DatasetView as DatasetViewClass,
} from './descriptor';

/** List the datasets the backend serves (id + table stats + capabilities), every source's in turn. */
export async function listDatasets(fetcher: Fetcher = apiFetch) {
	const r = await fetcher(apiUrl('/api/datasets'));
	return asJson(r, DatasetsResponseSchema).then((d) => d.sources.flatMap((s) => s.datasets));
}

/** One dataset's descriptor, parsed and wrapped in a DatasetView: its tables at `at` (each `<table>@<version>@<commit time>`, the
 *  versions its page reads at), else at the versions the reader's open of it holds, or with `latest` at each table's
 *  latest version (`?latest=true`, a Refresh's). */
export async function getDatasetView(
	datasetId: string,
	isDefault: boolean,
	{
		latest = false,
		at = [],
		fetcher = apiFetch,
	}: { latest?: boolean; at?: readonly string[]; fetcher?: Fetcher } = {},
): Promise<DatasetView> {
	const query = new URLSearchParams(at.map((version) => ['at', version]));
	if (latest && at.length === 0) query.set('latest', 'true');
	const path = `/api/datasets/${encodeURIComponent(datasetId)}/descriptor`;
	const r = await fetcher(apiUrl(query.size === 0 ? path : `${path}?${query}`));
	if (!r.ok) throw await apiErrorFrom(r);
	// Parse directly (not via asJson) so the value keeps the schema's OUTPUT type,
	// where `.default()`-ed fields are required — the DatasetView ctor's shape.
	const descriptor = v.parse(DatasetDescriptorSchema, await r.json());
	return new DatasetViewClass(descriptor).withDatasetParam(isDefault);
}

// ── Embedding Atlas ───────────────────────────────────────────────────────
/** The projection spaces the atlas can render — names come from the descriptor
 *  (`declared.atlas[].name`), so this is `string`, not a fixed corpus set. */
export type AtlasSpace = string;

const AtlasStatusSchema = v.object({
	projected: v.boolean(),
	space: v.optional(v.string()),
	// Which named spaces are built (gates the space toggle).
	spaces: v.optional(v.record(v.string(), v.boolean())),
});
export type AtlasStatus = v.InferOutput<typeof AtlasStatusSchema>;

export async function getAtlasStatus(
	space: AtlasSpace,
	fetcher: Fetcher = apiFetch,
): Promise<AtlasStatus> {
	const ds = activeView().datasetParam();
	const q = ds ? `&dataset=${encodeURIComponent(ds)}` : '';
	return asJson(
		await fetcher(apiUrl(`/api/atlas/status?space=${encodeURIComponent(space)}${q}`)),
		AtlasStatusSchema,
	);
}

/** A factorized (codes, labels) pair from one Arrow DICTIONARY column. */
export interface DictColumn {
	codes: Int32Array;
	labels: string[];
}

/** One value a point of an identity key field: all numbers, or all texts. */
export type KeyColumn = (number | string)[];

/** Decoded point arrays for a space. Identity keys beyond the doc key and the
 *  categorical colour channels are keyed by name (descriptor-driven), so no
 *  corpus column appears in the type. */
export interface AtlasPoints {
	/** How many points the arrays hold room for. */
	count: number;
	/** How many points the space holds as far as the page knows (its rows, until every chunk has said its points). */
	total?: number;
	/** Where the space is drawn from its sample: how many of the arrays' first points are the sample's. */
	sample?: number;
	space?: string;
	x: Float32Array;
	y: Float32Array;
	xBits: Uint16Array;
	yBits: Uint16Array;
	docs: string[];
	doc: Int32Array;
	docFiles?: string[];
	rowid?: number[];
	cluster?: Int32Array;
	/** Non-doc identity key columns (e.g. the 2nd/3rd key field) by field name, as the table holds them: a column of
	 *  numbers, or one of texts. */
	keys: Record<string, KeyColumn>;
	/** Categorical colour channels (language/topic/…) by channel name. */
	channels: Record<string, DictColumn>;
	/** One byte a point, set where its chunk has arrived; absent where every point is (one chunk decoded alone). A point
	 *  not yet arrived has no position, no doc (-1) and no codes, and is not drawn. */
	loaded?: Uint8Array;
}

function dictColumn(vec: Vector | null): DictColumn | null {
	if (!vec) return null;
	let labels: string[] = [];
	for (const d of vec.data) {
		if (d.dictionary && labels.length === 0) labels = d.dictionary.toArray() as string[];
	}
	return { codes: concatInt32(vec), labels };
}

function concatInt32(vec: Vector): Int32Array {
	const chunks = vec.data;
	if (chunks.length === 1) return (chunks[0]!.values as Int32Array).subarray(0, chunks[0]!.length);
	let total = 0;
	for (const d of chunks) total += d.length;
	const out = new Int32Array(total);
	let off = 0;
	for (const d of chunks) {
		out.set((d.values as Int32Array).subarray(0, d.length), off);
		off += d.length;
	}
	return out;
}

function int32Column(vec: Vector | null): Int32Array {
	return (vec?.toArray() ?? new Int32Array()) as Int32Array;
}

function u16Column(vec: Vector | null): Uint16Array {
	return (vec?.toArray() ?? new Uint16Array()) as Uint16Array;
}

/** Decode raw float16 bits → an owned Float32Array (CPU math). */
function f16ToF32(bits: Uint16Array): Float32Array {
	const out = new Float32Array(bits.length);
	for (let i = 0; i < bits.length; i++) {
		const h = bits[i]!;
		const expo = (h & 0x7c00) >> 10;
		const sigf = (h & 0x03ff) / 1024;
		const sign = (h & 0x8000) === 0 ? 1 : -1;
		if (expo === 0x1f) out[i] = sign * (sigf ? Number.NaN : Infinity);
		else if (expo === 0x00) out[i] = sign * (sigf ? 6.103515625e-5 * sigf : 0);
		else out[i] = sign * 2 ** (expo - 15) * (1 + sigf);
	}
	return out;
}

function numberColumn(vec: Vector | null): number[] {
	if (!vec) return [];
	const out: number[] = [];
	for (const v of vec) out.push(Number(v));
	return out;
}

/** A key field's values. The viewer sends a key that is no number as a dictionary of its texts. */
function keyColumn(vec: Vector): KeyColumn {
	if (!DataType.isDictionary(vec.type)) return numberColumn(vec);
	const { codes, labels } = dictColumn(vec)!;
	return Array.from(codes, (code) => labels[code] ?? '');
}

/** What a key column holds of a point that has not arrived: of the kind it holds of those that have, which `values`
 *  shows, so a column of numbers stays one of numbers. */
const noKey = (values: KeyColumn): number | string =>
	typeof values[0] === 'string' ? '' : Number.NaN;

function decodeAtlasPoints(
	table: Rows['table'],
	view: ReturnType<typeof activeView>,
	space: AtlasSpace,
): AtlasPoints {
	const md = table.schema.metadata;

	const count = Number(md.get('count') ?? table.numRows);
	const spaceMeta = md.get('space');
	const docFilesMeta = md.get('docFiles');

	const doc = dictColumn(table.getChild('doc'));
	if (!doc) throw new ApiError(502, 'malformed /api/atlas/points payload: no doc column');

	const xBits = u16Column(table.getChild('x'));
	const yBits = u16Column(table.getChild('y'));

	// Non-doc identity key columns, by field name.
	const keys: Record<string, KeyColumn> = {};
	for (const field of view.keyFields) {
		if (field === view.docKeyField) continue;
		const col = table.getChild(field);
		if (col) keys[field] = keyColumn(col);
	}

	// Declared categorical channels, by channel name.
	const channels: Record<string, DictColumn> = {};
	for (const name of view.atlasChannels(space)) {
		const col = dictColumn(table.getChild(name));
		if (col) channels[name] = col;
	}

	const data: AtlasPoints = {
		count,
		docs: doc.labels,
		doc: doc.codes,
		xBits,
		yBits,
		x: f16ToF32(xBits),
		y: f16ToF32(yBits),
		keys,
		channels,
	};
	if (spaceMeta) data.space = spaceMeta;
	if (docFilesMeta) data.docFiles = v.parse(v.array(v.string()), JSON.parse(docFilesMeta));
	const rowid = table.getChild('rowid');
	if (rowid) data.rowid = numberColumn(rowid);
	const cluster = table.getChild('cluster');
	if (cluster) data.cluster = int32Column(cluster);

	if (!Number.isFinite(data.count) || data.count < 0) {
		throw new ApiError(
			502,
			`malformed /api/atlas/points payload: count ${md.get('count')} is no row count`,
		);
	}
	// Every per-point column must hold one value per point: a short one would read past its end and
	// draw, select or open the wrong row.
	const lengths: [string, number][] = [
		['x', data.x.length],
		['y', data.y.length],
		['doc', data.doc.length],
		...(data.rowid ? [['rowid', data.rowid.length] as [string, number]] : []),
		...(data.cluster ? [['cluster', data.cluster.length] as [string, number]] : []),
		...Object.entries(keys).map(([name, col]): [string, number] => [name, col.length]),
		...Object.entries(channels).map(([name, col]): [string, number] => [name, col.codes.length]),
	];
	for (const [name, length] of lengths) {
		if (length !== data.count) {
			throw new ApiError(
				502,
				`malformed /api/atlas/points payload: column ${name} holds ${length} values for ${data.count} points`,
			);
		}
	}
	return data;
}

/** What the atlas's manifest says of a space (`GET /api/atlas/points`, `docs/design/data-path.md` §8.3): its chunks,
 *  the rows in all, the box the chunks it bounds lie in, and how many points a page reads whole and holds in detail. */
export interface AtlasManifest {
	space?: string;
	/** The rows in all: the most points the space holds (a row with no position is no point). */
	count: number;
	/** The table version the chunks were planned at, as its sample's read names it; null where the answer names none. */
	version: string | null;
	chunks: ChunkRef[];
	/** The box every chunk the manifest bounds lies in; null where it bounds none. */
	box: Box | null;
	/** The most points the page reads whole; a space past it is drawn from its sample first. */
	whole: number;
	/** The most points of a sampled space held in detail at once. */
	detail: number;
}

/** The union of `boxes`, or null where there is none. */
function unionOf(boxes: Iterable<Box | null>): Box | null {
	const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
	for (const b of boxes) {
		if (!b) continue;
		box.minX = Math.min(box.minX, b.minX);
		box.minY = Math.min(box.minY, b.minY);
		box.maxX = Math.max(box.maxX, b.maxX);
		box.maxY = Math.max(box.maxY, b.maxY);
	}
	return Number.isFinite(box.minX) ? box : null;
}

/** A whole number the manifest's metadata says, or `fallback` where it says none. */
function countMeta(rows: Rows, key: string, fallback: number): number {
	const raw = rows.meta(key);
	if (raw === null || raw === undefined) return fallback;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < 0)
		throw new ApiError(502, `malformed /api/atlas/points manifest: ${key} ${raw}`);
	return n;
}

/** The atlas's manifest of `space`, read once per entry. */
export function atlasManifestOf(entry: Entry): AtlasManifest {
	return entry.derive('atlas-manifest', ({ rows }) => {
		const chunks = chunksOf(rows);
		const space = rows.meta('space');
		return {
			...(space ? { space } : {}),
			count: countMeta(rows, 'count', 0),
			version: rows.meta('version') ?? null,
			chunks,
			box: unionOf(chunks.map((c) => c.box)),
			whole: countMeta(rows, 'whole', Number.MAX_SAFE_INTEGER),
			detail: countMeta(rows, 'detail', 0),
		};
	});
}

/** Whether a space of `manifest` is drawn from its sample first: past the points a page reads whole. */
export const isSampled = (manifest: AtlasManifest): boolean => manifest.count > manifest.whole;

/** The float16 bits of NaN: a point not yet arrived has no position. */
const F16_NAN = 0x7e00;

/** The box a chunk's or a sample's own metadata says its points lie in, or null. */
function boxOfMeta(table: Rows['table']): Box | null {
	const md = table.schema.metadata;
	const [minX, minY, maxX, maxY] = ['min_x', 'min_y', 'max_x', 'max_y'].map((k) =>
		md.has(k) ? Number(md.get(k)) : Number.NaN,
	) as [number, number, number, number];
	return [minX, minY, maxX, maxY].every(Number.isFinite) ? { minX, minY, maxX, maxY } : null;
}

/**
 * A space's points as they arrive, in arrays of a fixed size whose indices do not move while a point is held.
 *
 * A space within the points a page reads whole ({@link AtlasManifest.whole}) is laid out in the manifest's order: each
 * chunk at its place (the rows before it in the manifest come first, whichever chunk arrived first), so a point's index
 * is the same however its chunks arrived. A space past it is **sampled**: its sample's points first, then an arena of
 * slots, each the size of the manifest's largest chunk and as many as {@link AtlasManifest.detail} points hold, into
 * which the chunks that fill the view are written, one a slot, and from which they are released when the view leaves
 * them ({@link AtlasAssembly.wanted}, {@link AtlasAssembly.release}). A slot fits any chunk, so a chunk the view wants
 * always finds room once those it no longer wants are released, whatever the sizes held before (a fragment's last chunk
 * is short, and a chunk's rows with no position are no points); a sample point whose chunk is held is not drawn, since
 * the chunk draws it. Each chunk's own dictionaries are read against
 * one list per channel and of the docs seen, so a code means one thing across chunks.
 */
export class AtlasAssembly {
	readonly manifest: AtlasManifest;
	/** Whether the space is drawn from its sample first. */
	readonly sampled: boolean;
	readonly #view: ReturnType<typeof activeView>;
	readonly #space: AtlasSpace;
	readonly #order = new Map<string, number>();
	/** Where each placed chunk lies: its first index and the indices it may take. */
	readonly #placed = new Map<string, { at: number; size: number }>();
	/** How many points each written chunk holds. */
	readonly #filled = new Map<string, number>();
	/** The points a slot of the detail arena holds, and the first index of each slot free, lowest last. */
	#slot = 0;
	#free: number[] = [];
	/** The sample's points, by the chunk whose rows they are. */
	readonly #sampleOf = new Map<string, Uint32Array>();
	/** The cluster and channel codes of the sample points a held chunk hides, kept to be drawn again at its release: a
	 *  hidden point has none, so no legend counts it and no cluster's selection takes it. */
	readonly #hiddenCodes = new Map<
		string,
		{ cluster: Int32Array; channels: Record<string, Int32Array> }
	>();
	/** The boxes chunks said of themselves, and those their sample points bound. */
	readonly #learned = new Map<string, Box>();
	readonly #sampleBox = new Map<string, Box>();
	readonly #sampleCount: number;
	readonly #docIndex = new Map<string, number>();
	readonly #labelIndex: Record<string, Map<string, number>> = {};
	readonly #seen = new Set<string>();
	readonly #points: AtlasPoints;
	#hasRowid = false;
	#hasCluster = false;

	constructor(
		manifest: AtlasManifest,
		view: ReturnType<typeof activeView>,
		space: AtlasSpace,
		sample: Entry | null = null,
	) {
		this.manifest = manifest;
		this.#view = view;
		this.#space = space;
		this.sampled = sample !== null;
		manifest.chunks.forEach((chunk, i) => this.#order.set(chunk.id, i));
		const sampleTable = sample?.rows.table ?? null;
		this.#sampleCount = sampleTable
			? Number(sampleTable.schema.metadata.get('count') ?? sampleTable.numRows)
			: 0;
		let n: number;
		if (this.sampled) {
			this.#slot = Math.max(1, ...manifest.chunks.map((chunk) => chunk.rows));
			const slots = Math.floor(manifest.detail / this.#slot);
			n = this.#sampleCount + slots * this.#slot;
			for (let k = slots - 1; k >= 0; k--) this.#free.push(this.#sampleCount + k * this.#slot);
		} else {
			let at = 0;
			for (const chunk of manifest.chunks) {
				this.#placed.set(chunk.id, { at, size: chunk.rows });
				at += chunk.rows;
			}
			n = at;
		}
		const channels: Record<string, DictColumn> = {};
		for (const name of view.atlasChannels(space)) {
			channels[name] = { codes: new Int32Array(n).fill(-1), labels: [] };
			this.#labelIndex[name] = new Map();
		}
		this.#points = {
			count: n,
			total: manifest.count,
			x: new Float32Array(n).fill(Number.NaN),
			y: new Float32Array(n).fill(Number.NaN),
			xBits: new Uint16Array(n).fill(F16_NAN),
			yBits: new Uint16Array(n).fill(F16_NAN),
			docs: [],
			doc: new Int32Array(n).fill(-1),
			docFiles: [],
			rowid: new Array<number>(n).fill(Number.NaN),
			cluster: new Int32Array(n).fill(-1),
			// Made by the first chunk written, which tells whether a field's keys are numbers or texts.
			keys: {},
			channels,
			loaded: new Uint8Array(n),
			...(this.sampled ? { sample: this.#sampleCount } : {}),
			...(manifest.space ? { space: manifest.space } : {}),
		};
		if (sampleTable) this.#addSample(sampleTable);
	}

	/** The bytes its arrays hold (counted with the manifest's entry), a text key's own characters apart. */
	get bytes(): number {
		const p = this.#points;
		const n = p.count;
		const keyed = this.#view.keyFields.filter((field) => field !== this.#view.docKeyField);
		return (
			n * (4 + 4 + 2 + 2 + 4 + 8 + 4 + 1) +
			keyed.length * n * 8 +
			Object.keys(p.channels).length * n * 4
		);
	}

	/** Whether the chunk `id` is written and held. */
	has(id: string): boolean {
		return this.#filled.has(id);
	}

	/** The sample's points that are rows of the chunk `id` (none where the space is not sampled). */
	samplePoints(id: string): Uint32Array {
		return this.#sampleOf.get(id) ?? new Uint32Array();
	}

	/** The chunks written and held. */
	held(): string[] {
		return [...this.#filled.keys()];
	}

	/** The box `chunk`'s points lie in: the manifest's, else what the chunk said of itself, else what its sample points
	 *  bound (a box that may be smaller than its chunk's), else null. */
	boxOf(chunk: ChunkRef): Box | null {
		return chunk.box ?? this.#learned.get(chunk.id) ?? this.#sampleBox.get(chunk.id) ?? null;
	}

	/** The box every point the page knows of lies in: the manifest's, else the one the sample and the chunks arrived
	 *  bound (which grows as they arrive), else the unit square. */
	get box(): Box {
		return (
			this.manifest.box ??
			unionOf([...this.#sampleBox.values(), ...this.#learned.values()]) ?? {
				minX: 0,
				minY: 0,
				maxX: 1,
				maxY: 1,
			}
		);
	}

	/** The points the space holds as far as the page knows: every point of a chunk written, and the rows of the rest. */
	get total(): number {
		if (this.sampled) return this.manifest.count;
		let n = 0;
		for (const chunk of this.manifest.chunks) n += this.#filled.get(chunk.id) ?? chunk.rows;
		return n;
	}

	/**
	 * The chunks the view `view` (every point, where null) should hold. Whole: each whose box meets it, or that has none.
	 * Sampled: those whose box meets it, ranked by how many of their sample points lie in it (equals in the manifest's
	 * order), as many as the arena has slots; so where a table's rows lie in spatial order a zoom fills the
	 * view whole, where they do not the chunks that add the most points to it come first, and one view always wants the
	 * same chunks, so a view returned to is drawn from the chunks it had.
	 */
	wanted(view: Box | null): Set<string> {
		const meets = (box: Box | null): boolean =>
			view === null || box === null || overlaps(box, view);
		if (!this.sampled)
			return new Set(this.manifest.chunks.filter((c) => meets(c.box)).map((c) => c.id));
		const p = this.#points;
		const ranked: { chunk: ChunkRef; score: number; order: number }[] = [];
		for (const chunk of this.manifest.chunks) {
			if (!meets(this.boxOf(chunk))) continue;
			const mine = this.#sampleOf.get(chunk.id);
			let score = 0;
			if (mine) {
				if (view === null) score = mine.length;
				else
					for (const i of mine) {
						const x = p.x[i]!;
						const y = p.y[i]!;
						if (x >= view.minX && x <= view.maxX && y >= view.minY && y <= view.maxY) score += 1;
					}
			}
			ranked.push({ chunk, score, order: this.#order.get(chunk.id) ?? 0 });
		}
		ranked.sort((a, b) => b.score - a.score || a.order - b.order);
		const slots = (this.#points.count - this.#sampleCount) / this.#slot;
		return new Set(ranked.slice(0, slots).map(({ chunk }) => chunk.id));
	}

	/** Write `chunk`'s points (its entry, `/api/atlas/points/{chunk}`) at its place, or in a free slot of the detail
	 *  arena: the range of indices it filled, or null where it was written already, is not the manifest's, or every slot
	 *  is held (a chunk the view wants finds one once those it left are released). */
	add(chunk: ChunkRef, entry: Entry): [number, number] | null {
		if (this.#filled.has(chunk.id) || !this.#order.has(chunk.id)) return null;
		const table = entry.rows.table;
		const part = decodeAtlasPoints(table, this.#view, this.#space);
		if (part.count > chunk.rows)
			throw new ApiError(
				502,
				`malformed /api/atlas/points chunk: ${part.count} points where the manifest lists ${chunk.rows} rows`,
			);
		const free = this.sampled ? this.#free.pop() : undefined;
		if (this.sampled && free === undefined) return null;
		const place = free !== undefined ? { at: free, size: this.#slot } : this.#placed.get(chunk.id)!;
		this.#placed.set(chunk.id, place);
		this.#write(part, place.at);
		this.#filled.set(chunk.id, part.count);
		const box = boxOfMeta(table);
		if (box) this.#learned.set(chunk.id, box);
		const p = this.#points;
		p.loaded!.fill(1, place.at, place.at + part.count);
		const hidden = this.#sampleOf.get(chunk.id);
		if (hidden && hidden.length > 0) {
			const kept = {
				cluster: Int32Array.from(hidden, (i) => p.cluster![i]!),
				channels: {} as Record<string, Int32Array>,
			};
			for (const [name, column] of Object.entries(p.channels))
				kept.channels[name] = Int32Array.from(hidden, (i) => column.codes[i]!);
			this.#hiddenCodes.set(chunk.id, kept);
			for (const i of hidden) {
				p.loaded![i] = 0;
				p.cluster![i] = -1;
				for (const column of Object.values(p.channels)) column.codes[i] = -1;
			}
		}
		return [place.at, place.at + part.count];
	}

	/** Let go of the held chunk `id` of a sampled space: its indices emptied and given back to the arena, and its sample
	 *  points drawn again. The range it held, or null where it held none. */
	release(id: string): [number, number] | null {
		const place = this.#placed.get(id);
		if (!this.sampled || !place || !this.#filled.has(id)) return null;
		const count = this.#filled.get(id)!;
		this.#filled.delete(id);
		this.#placed.delete(id);
		const p = this.#points;
		const [from, to] = [place.at, place.at + place.size];
		p.loaded!.fill(0, from, to);
		p.x.fill(Number.NaN, from, to);
		p.y.fill(Number.NaN, from, to);
		p.xBits.fill(F16_NAN, from, to);
		p.yBits.fill(F16_NAN, from, to);
		p.doc.fill(-1, from, to);
		p.rowid!.fill(Number.NaN, from, to);
		p.cluster!.fill(-1, from, to);
		for (const column of Object.values(p.keys)) column.fill(noKey(column), from, to);
		for (const column of Object.values(p.channels)) column.codes.fill(-1, from, to);
		const hidden = this.#sampleOf.get(id) ?? new Uint32Array();
		const kept = this.#hiddenCodes.get(id);
		this.#hiddenCodes.delete(id);
		hidden.forEach((i, k) => {
			p.loaded![i] = 1;
			if (!kept) return;
			p.cluster![i] = kept.cluster[k]!;
			for (const [name, codes] of Object.entries(kept.channels)) {
				const column = p.channels[name];
				if (column) column.codes[i] = codes[k]!;
			}
		});
		this.#free.push(from);
		this.#free.sort((a, b) => b - a);
		return [from, from + count];
	}

	/** The points as they stand: a new value over the same arrays, so a view that compares what it was given sees each
	 *  arrival (its typed arrays are new views onto the same buffers). */
	points(): AtlasPoints {
		const p = this.#points;
		const channels: Record<string, DictColumn> = {};
		for (const [name, column] of Object.entries(p.channels))
			if (this.#seen.has(name))
				channels[name] = { codes: column.codes.subarray(0), labels: [...column.labels] };
		const out: AtlasPoints = {
			...p,
			total: this.total,
			x: p.x.subarray(0),
			y: p.y.subarray(0),
			xBits: p.xBits.subarray(0),
			yBits: p.yBits.subarray(0),
			doc: p.doc.subarray(0),
			docs: [...p.docs],
			docFiles: [...p.docFiles!],
			loaded: p.loaded!.subarray(0),
			channels,
		};
		if (!this.#hasRowid) delete out.rowid;
		if (this.#hasCluster) out.cluster = p.cluster!.subarray(0);
		else delete out.cluster;
		return out;
	}

	/** The sample's points at the arrays' start, each put under the chunk whose rows it is (by its fragment and live-row
	 *  offset), with the box they bound as that chunk's until it says its own. */
	#addSample(table: Rows['table']): void {
		const part = decodeAtlasPoints(table, this.#view, this.#space);
		this.#write(part, 0);
		this.#points.loaded!.fill(1, 0, part.count);
		const fragments = table.getChild('fragment');
		const offsets = table.getChild('offset');
		if (!fragments || !offsets) return;
		const byFragment = new Map<number, ChunkRef[]>();
		for (const chunk of this.manifest.chunks) {
			const list = byFragment.get(chunk.fragment) ?? [];
			list.push(chunk);
			byFragment.set(chunk.fragment, list);
		}
		const members = new Map<string, number[]>();
		for (let i = 0; i < part.count; i++) {
			const offset = Number(offsets.get(i));
			const chunk = byFragment
				.get(Number(fragments.get(i)))
				?.find((c) => c.start <= offset && offset < c.end);
			if (!chunk) continue;
			const list = members.get(chunk.id) ?? [];
			list.push(i);
			members.set(chunk.id, list);
		}
		const p = this.#points;
		for (const [id, list] of members) {
			this.#sampleOf.set(id, Uint32Array.from(list));
			const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
			for (const i of list) {
				box.minX = Math.min(box.minX, p.x[i]!);
				box.minY = Math.min(box.minY, p.y[i]!);
				box.maxX = Math.max(box.maxX, p.x[i]!);
				box.maxY = Math.max(box.maxY, p.y[i]!);
			}
			if (Number.isFinite(box.minX)) this.#sampleBox.set(id, box);
		}
	}

	/** `part`'s values written from index `at`. */
	#write(part: AtlasPoints, at: number): void {
		const p = this.#points;
		p.xBits.set(part.xBits, at);
		p.yBits.set(part.yBits, at);
		p.x.set(part.x, at);
		p.y.set(part.y, at);
		const docCode = part.docs.map((doc, code) => {
			let index = this.#docIndex.get(doc);
			if (index === undefined) {
				index = p.docs.length;
				this.#docIndex.set(doc, index);
				p.docs.push(doc);
				p.docFiles!.push(part.docFiles?.[code] ?? doc);
			}
			return index;
		});
		for (let i = 0; i < part.count; i++) p.doc[at + i] = docCode[part.doc[i]!] ?? -1;
		if (part.rowid) {
			this.#hasRowid = true;
			for (let i = 0; i < part.count; i++) p.rowid![at + i] = part.rowid[i]!;
		}
		if (part.cluster) {
			this.#hasCluster = true;
			p.cluster!.set(part.cluster, at);
		}
		for (const [field, values] of Object.entries(part.keys)) {
			const into = (p.keys[field] ??= new Array<number | string>(p.count).fill(noKey(values)));
			for (let i = 0; i < part.count; i++) into[at + i] = values[i]!;
		}
		for (const [name, column] of Object.entries(part.channels)) {
			const into = p.channels[name];
			const index = this.#labelIndex[name];
			if (!into || !index) continue;
			this.#seen.add(name);
			const codeOf = column.labels.map((label) => {
				let code = index.get(label);
				if (code === undefined) {
					code = into.labels.length;
					index.set(label, code);
					into.labels.push(label);
				}
				return code;
			});
			for (let i = 0; i < part.count; i++) into.codes[at + i] = codeOf[column.codes[i]!] ?? -1;
		}
	}
}

/** The assembly of `space`'s points over the manifest `entry` (and the space's `sample`, where it is drawn from one):
 *  one per manifest, shared by every view of it and counted with its entry. */
export function atlasAssemblyOf(
	entry: Entry,
	view: ReturnType<typeof activeView>,
	space: AtlasSpace,
	sample: Entry | null = null,
): AtlasAssembly {
	return entry.derive(
		`atlas-assembly ${view.id} ${space}${sample ? ` ${sample.version}` : ''}`,
		() => new AtlasAssembly(atlasManifestOf(entry), view, space, sample),
		(assembly) => assembly.bytes,
	);
}

/** Full rows for a selection, addressed by stable Lance `_rowid` (up to 1000 of them per lasso), as columns. */
export async function getAtlasChunks(rowids: number[], fetcher: Fetcher = apiFetch): Promise<Rows> {
	const ds = activeView().datasetParam();
	const url = ds ? `/api/atlas/chunks?dataset=${encodeURIComponent(ds)}` : '/api/atlas/chunks';
	const body = JSON.stringify({ rowids });
	const r = await fetcher(apiUrl(url), {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body,
	});
	return (await answerOf('atlas-rows', r, apiUrl(url), body)).rows;
}

// ── Topics (Tree page, capability-gated) ────────────────────────────────────
export interface TopicNode {
	name: string;
	/** What a set-up tree's node filters its table's rows by (the row's id, or the path to it). */
	id?: string | undefined;
	value?: number | undefined;
	children?: TopicNode[] | undefined;
}

const TopicNodeSchema: v.GenericSchema<TopicNode> = v.lazy(() =>
	v.object({
		name: v.string(),
		id: v.optional(v.string()),
		value: v.optional(v.number()),
		children: v.optional(v.array(TopicNodeSchema)),
	}),
);

const TopicsResponseSchema = v.object({
	built: v.boolean(),
	layers: v.pipe(v.number(), v.integer()),
	n_chunks: v.pipe(v.number(), v.integer()),
	hierarchy: v.nullable(TopicNodeSchema),
	noise_label: v.optional(v.string()),
});
export type TopicsResponse = v.InferOutput<typeof TopicsResponseSchema>;

export async function getTopics(fetcher: Fetcher = apiFetch): Promise<TopicsResponse> {
	return asJson(await fetcher(apiUrl(`/api/topics${datasetSuffix()}`)), TopicsResponseSchema);
}

// ── Knowledge graph (Graph page, capability-gated) ──────────────────────────
export const GraphStatusSchema = v.object({
	built: v.boolean(),
	entities: v.pipe(v.number(), v.integer()),
	relations: v.pipe(v.number(), v.integer()),
	mentions: v.pipe(v.number(), v.integer()),
	videos: v.pipe(v.number(), v.integer()),
	/** What the bounded read of the graph's tables left out, or null when it was built from every row. */
	cut: v.nullable(v.string()),
});
export type GraphStatus = v.InferOutput<typeof GraphStatusSchema>;

export async function getGraphStatus(fetcher: Fetcher = apiFetch): Promise<GraphStatus> {
	return asJson(await fetcher(apiUrl(`/api/graph/status${datasetSuffix()}`)), GraphStatusSchema);
}

export type CypherValue = string | number | boolean | null;

/** The Cypher console's answer: the engine's columns and rows as it answered them, or its error. */
export interface GraphCypherResponse {
	built: boolean;
	columns: string[];
	rows: CypherValue[][];
	error: string | null;
}

/** A cell of the engine's answer as the console's table prints it. */
function cypherValue(plain: unknown): CypherValue {
	if (plain === null || typeof plain === 'string' || typeof plain === 'number') return plain;
	if (typeof plain === 'boolean') return plain;
	return JSON.stringify(plain);
}

/** Read the console's `POST /api/graph/cypher` answer: one stream, `built` and `error` in its metadata. A
 *  refusal is the service's {@link ApiError}. */
export function cypherOf(entry: Entry): GraphCypherResponse {
	return entry.derive('cypher', ({ rows }) => cypherTable(rows));
}

function cypherTable(rows: Rows): GraphCypherResponse {
	const columns = rows.names;
	const vectors = columns.map((name) => rows.column(name));
	return {
		built: rows.meta('built') === 'true',
		columns,
		rows: Array.from({ length: rows.length }, (_, i) =>
			vectors.map((vector) => cypherValue(cellValue(vector, i))),
		),
		error: rows.meta('error') || null,
	};
}

export interface GraphMatch {
	entity_id: string;
	name: string;
	entity_type: string;
	mention_count: number;
	videos: number;
}

export interface GraphSearchResponse {
	built: boolean;
	matches: GraphMatch[];
}

const text = (rows: Rows, name: string, i: number): string => String(rows.value(name, i) ?? '');
const count = (rows: Rows, name: string, i: number): number => Number(rows.value(name, i) ?? 0);
const seconds = (rows: Rows, name: string, i: number): number | null => {
	const at = rows.value(name, i);
	return at === null || at === undefined ? null : Number(at);
};

export async function searchGraphEntities(
	q: string,
	fetcher: Fetcher = apiFetch,
): Promise<GraphSearchResponse> {
	const ds = activeView().datasetParam();
	const dsq = ds ? `&dataset=${encodeURIComponent(ds)}` : '';
	const url = apiUrl(`/api/graph/search?q=${encodeURIComponent(q)}${dsq}`);
	const entry = await answerOf('graph-search', await fetcher(url), url);
	// The match list is a DOM list: one object per match it shows.
	return entry.derive('graph-search', ({ rows }) => ({
		built: rows.meta('built') === 'true',
		matches: Array.from({ length: rows.length }, (_, i) => ({
			entity_id: text(rows, 'entity_id', i),
			name: text(rows, 'name', i),
			entity_type: text(rows, 'entity_type', i),
			mention_count: count(rows, 'mention_count', i),
			videos: count(rows, 'videos', i),
		})),
	}));
}

export interface GraphEntity {
	entity_id: string;
	name: string;
	entity_type: string;
	mention_count: number;
}

/** A passage a node is found in: its document, its words and a title, and the seconds it runs from and to where the
 *  dataset's passages are timed. */
export interface GraphPassage {
	passage_id: string;
	doc_id: string;
	title: string;
	start: number | null;
	end: number | null;
	text: string;
}

export interface GraphNeighbor {
	entity_id: string;
	name: string;
	entity_type: string;
	direction: 'out' | 'in';
	/** The kinds of the relationships between the two, and what those say, a line each. */
	relation: string;
	description: string;
}

export interface GraphCooccur {
	entity_id: string;
	name: string;
	shared: number;
}

export interface GraphEntityResponse {
	built: boolean;
	entity: GraphEntity | null;
	passages: GraphPassage[];
	neighbors: GraphNeighbor[];
	cooccur: GraphCooccur[];
	/** How many more of each the graph holds than are listed here. */
	more: { passages: number; neighbors: number; cooccur: number };
	/** Why the id names no one node of the graph, as the viewer says it; null where it names one. */
	why: string | null;
}

/** Each row of `rows` as `make` builds it: the entity panel lists them as DOM. */
const listed = <T>(rows: Rows, make: (i: number) => T): T[] =>
	Array.from({ length: rows.length }, (_, i) => make(i));

export async function getGraphEntity(
	entityId: string,
	fetcher: Fetcher = apiFetch,
): Promise<GraphEntityResponse> {
	const params = new URLSearchParams({ id: entityId });
	const ds = activeView().datasetParam();
	if (ds) params.set('dataset', ds);
	const url = apiUrl(`/api/graph/entity?${params}`);
	return (await answerOf('graph-entity', await fetcher(url), url)).derive(
		'graph-entity',
		graphEntityOf,
	);
}

function graphEntityOf(parts: Entry): GraphEntityResponse {
	const door = '/api/graph/entity';
	const entity = partOf(parts, 'entity', door);
	const passages = partOf(parts, 'passages', door);
	const neighbors = partOf(parts, 'neighbors', door);
	const cooccur = partOf(parts, 'cooccur', door);
	const moreOf = (rows: Rows): number => Number(rows.meta('more') ?? 0);
	return {
		built: builtOf(parts),
		entity:
			entity.length === 0
				? null
				: {
						entity_id: text(entity, 'entity_id', 0),
						name: text(entity, 'name', 0),
						entity_type: text(entity, 'entity_type', 0),
						mention_count: count(entity, 'mention_count', 0),
					},
		passages: listed(passages, (i) => ({
			passage_id: text(passages, 'passage_id', i),
			doc_id: text(passages, 'doc_id', i),
			title: text(passages, 'title', i),
			start: seconds(passages, 'start', i),
			end: seconds(passages, 'end', i),
			text: text(passages, 'text', i),
		})),
		neighbors: listed(neighbors, (i) => ({
			entity_id: text(neighbors, 'entity_id', i),
			name: text(neighbors, 'name', i),
			entity_type: text(neighbors, 'entity_type', i),
			direction: text(neighbors, 'direction', i) === 'in' ? 'in' : 'out',
			relation: text(neighbors, 'relation', i),
			description: text(neighbors, 'description', i),
		})),
		cooccur: listed(cooccur, (i) => ({
			entity_id: text(cooccur, 'entity_id', i),
			name: text(cooccur, 'name', i),
			shared: count(cooccur, 'shared', i),
		})),
		more: {
			passages: moreOf(passages),
			neighbors: moreOf(neighbors),
			cooccur: moreOf(cooccur),
		},
		why: entity.meta('why'),
	};
}

/** A graph's nodes as columns, one entry per node in each: what the layout and the GPU read. */
export interface GraphNodes {
	length: number;
	id: readonly string[];
	name: readonly string[];
	type: readonly string[];
	mentions: Float64Array;
	/** How many videos mention each node; zeros for a graph that counts none. */
	videos: Float64Array;
}

/** A graph's edges as columns. */
export interface GraphEdges {
	length: number;
	source: readonly string[];
	target: readonly string[];
	description: readonly string[];
	/** The kind of relationship each edge is (`WORKS_AT`), empty where the graph holds none. */
	type: readonly string[];
	/** How much each edge stands for: its summed weight, or how many rows join its two ends. */
	weight: Float64Array;
}

const texts = (rows: Rows, name: string): string[] => rows.texts(name).map((t) => t ?? '');
const counts = (rows: Rows, name: string): Float64Array =>
	rows.has(name)
		? rows.numbers(name).map((n) => (Number.isNaN(n) ? 0 : n))
		: new Float64Array(rows.length);

/** The `nodes` part of a graph answer as columns. */
export function graphNodesOf(rows: Rows): GraphNodes {
	return {
		length: rows.length,
		id: texts(rows, 'id'),
		name: texts(rows, 'name'),
		type: texts(rows, 'type'),
		mentions: counts(rows, 'mentions'),
		videos: counts(rows, 'videos'),
	};
}

/** The `edges` part of a graph answer as columns. */
export function graphEdgesOf(rows: Rows): GraphEdges {
	return {
		length: rows.length,
		source: texts(rows, 'source'),
		target: texts(rows, 'target'),
		description: texts(rows, 'description'),
		type: rows.has('type') ? texts(rows, 'type') : new Array<string>(rows.length).fill(''),
		weight: counts(rows, 'weight'),
	};
}

export interface GraphSubgraphResponse {
	built: boolean;
	nodes: GraphNodes;
	edges: GraphEdges;
}

export async function getGraphSubgraph(
	entityId?: string,
	limit = 150,
	fetcher: Fetcher = apiFetch,
): Promise<GraphSubgraphResponse> {
	const params = new URLSearchParams({ limit: String(limit) });
	if (entityId !== undefined) params.set('entity_id', entityId);
	const ds = activeView().datasetParam();
	if (ds) params.set('dataset', ds);
	const door = '/api/graph/subgraph';
	const url = apiUrl(`/api/graph/subgraph?${params}`);
	const entry = await answerOf('graph-subgraph', await fetcher(url), url);
	return entry.derive('graph-subgraph', (parts) => ({
		built: builtOf(parts),
		nodes: graphNodesOf(partOf(parts, 'nodes', door)),
		edges: graphEdgesOf(partOf(parts, 'edges', door)),
	}));
}
