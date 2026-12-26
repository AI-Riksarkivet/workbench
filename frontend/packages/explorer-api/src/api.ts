/**
 * Typed client for the schema-agnostic FastAPI backend.
 *
 * A control answer (a descriptor, a status, a tree) is JSON, validated here so backend drift surfaces as
 * a clean error. A data answer (hits, a page of rows, a document's rows, the graph) is Arrow IPC with the
 * table's own column types (`docs/design/data-path.md` §5), read into columns by `@workbench/arrow/rows`; nothing
 * here names a corpus's columns. Per-row field access goes through the {@link DatasetView} (see
 * `$lib/descriptor`), which every renderer reads instead of hardcoding fields.
 */

import { Table } from 'apache-arrow';
import * as v from 'valibot';

import { chunksOf, readAllChunks } from '@workbench/arrow/chunks';
import { Rows, type Row } from '@workbench/arrow/rows';
import { store, type Entry } from '@workbench/arrow/store';

import { apiFetch, apiUrl, type Fetcher } from './base';
import { activeTable, activeView, type DatasetView, type SearchMode } from './descriptor';

export type { Alignment, SearchMode } from './descriptor';
export { activeView, alignmentsOf, registerView, relevanceOf, viewForHit } from './descriptor';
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

/** A document's rows, ordered by its declared start (`doc_id` in the answer's metadata). */
export interface DocChunks {
	doc_id: string;
	rows: Rows;
}

/** How a document's doors are told of it, first, and of its dataset, the active one where none is given: in the query,
 *  since a key is any text and a slash in it would end a path's segment. */
function ofDocument(key: string, dataset?: string): string {
	const ds = dataset ?? activeView().datasetParam();
	return new URLSearchParams({ key, ...(ds ? { dataset: ds } : {}) }).toString();
}

/** A document's rows, found then fetched (`docs/design/data-path.md` §8): the manifest at `/api/doc-chunks`, then every
 *  chunk it lists by the chunk's id, within the page's in-flight bytes, put together in the manifest's order (by the time each
 *  chunk starts; each chunk's rows ordered by their declared start). Lazy-fetched when a row opens so playback past the
 *  selected chunk still has its aligned track; re-opening a row of the same document is the entries the store holds.
 *  `dataset` names the dataset, the active one where none is given. */
export async function getDocChunks(
	docId: string,
	fetcher: Fetcher = apiFetch,
	dataset?: string,
): Promise<DocChunks> {
	const ds = dataset ?? activeView().datasetParam();
	const url = apiUrl(`/api/doc-chunks?${ofDocument(docId, dataset)}`);
	const manifest = await answerOf('doc-rows-manifest', await fetcher(url), url);
	const chunks = chunksOf(manifest.rows);
	const { entries, release } = await readAllChunks(
		'doc-rows-chunk',
		url,
		chunks,
		async (ref, signal) => {
			const where = new URLSearchParams({
				...(ds ? { dataset: ds } : {}),
				fragment: String(ref.fragment),
				start: String(ref.start),
				end: String(ref.end),
			});
			const r = await fetcher(apiUrl(`/api/doc-chunks/${ref.id}?${where}`), { signal });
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
	const url = apiUrl(`/api/diarization?${ofDocument(docId)}`);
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
	const url = apiUrl(`/api/document?${ofDocument(docId)}`);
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

/** The at most `n` items of the active dataset nearest the one `key` names, a value for each of its view's `keyFields`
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
