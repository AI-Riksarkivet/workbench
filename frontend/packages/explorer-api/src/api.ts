/**
 * Typed client for the schema-agnostic FastAPI backend.
 *
 * A control answer (a descriptor, a status, a tree) is JSON, validated here so backend drift surfaces as
 * a clean error. A data answer (hits, a page of rows, a document's rows, the graph) is Arrow IPC with the
 * table's own column types (`docs/design/data-path.md` §5), read into columns by `./arrow.ts`; nothing
 * here names a corpus's columns. Per-row field access goes through the {@link DatasetView} (see
 * `$lib/descriptor`), which every renderer reads instead of hardcoding fields.
 */

import { tableFromIPC, type Vector } from 'apache-arrow';
import { UrlMemo } from './memo';
import * as v from 'valibot';

import { cellValue, readParts, readRows, Rows } from './arrow';

import { apiFetch, apiUrl, type Fetcher } from './base';
import {
	activeTable,
	activeView,
	fanoutCorpora,
	AlignmentSchema,
	type Alignment,
	type DatasetView,
	type Row,
	type SearchMode,
} from './descriptor';

export type { Alignment, Row, SearchMode } from './descriptor';
export {
	activeView,
	alignmentsOf,
	registerView,
	relevanceOf,
	setFanoutCorpora,
	viewForHit,
} from './descriptor';
export { cellValue, readParts, readRows, Rows } from './arrow';
export { apiUrl, setApiBase, setTransport, type Fetcher, type Transport } from './base';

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

/** Which backend a BFF path proxies to. The media plane fans out to THREE services, so a bare
 *  "502 Bad Gateway" tells an operator nothing — it does not even say which one to go look at.
 *
 *  Seen for real: the annotator rendered `api 502: Bad Gateway` with a Retry button and no documents,
 *  and the cause was the VIEWER being OOM-killed while serving thumbnails. Nothing in the message
 *  pointed there. Derived from the request path rather than threaded through every call site, because
 *  the path is already on the Response and the mapping is a property of the BFF routes, not of callers.
 *  Kept in sync with `microfrontends/{media,annotator}/src/routes/api/**`. */
export function upstreamFor(path: string): string | null {
	const api = path.replace(/^\/(explorer|annotator)/, '');
	if (!api.startsWith('/api/')) return null;
	// Mirrors the BFF's own route shape: a few specific domains, and a catch-all. The catch-all
	// (`api/[...path]/+server.ts`) is `makeViewerProxy(env)` in BOTH zones, so defaulting to the viewer is
	// the routing table rather than a guess — and it means a newly added viewer path is named correctly
	// without touching this function.
	if (api.startsWith('/api/search')) return 'search';
	if (api.startsWith('/api/annotations')) return 'annotator';
	if (api.startsWith('/api/assist') || api.startsWith('/api/config')) return 'assist';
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

/** An answer's bytes, or the service's refusal as an {@link ApiError}. */
async function arrowBytes(r: Response): Promise<Uint8Array> {
	if (!r.ok) throw await apiErrorFrom(r);
	return new Uint8Array(await r.arrayBuffer());
}

/** A one-table data answer (`docs/design/data-path.md` §5), its columns as the table gave them. */
async function rowsOf(r: Response): Promise<Rows> {
	return readRows(await arrowBytes(r));
}

/** A several-table data answer, by part. */
async function partsOf(r: Response): Promise<Map<string, Rows>> {
	return readParts(await arrowBytes(r));
}

/** One part of a several-table answer; a door that answered without it broke its contract. */
function partOf(parts: Map<string, Rows>, name: string, door: string): Rows {
	const found = parts.get(name);
	if (!found) throw new ApiError(502, `malformed ${door} answer: no part ${name}`);
	return found;
}

/** Whether a graph answer says its graph is built: `built` in any part's metadata (a door may write it on each). */
function builtOf(parts: Map<string, Rows>): boolean {
	return [...parts.values()].some((rows) => rows.meta('built') === 'true');
}

/** A metadata value the door writes as JSON, read against `schema`; a value that does not hold is contract drift. */
function metaOf<T>(rows: Rows, key: string, schema: v.GenericSchema<T>, door: string): T {
	const parsed = v.safeParse(schema, rows.metaJson(key));
	if (!parsed.success)
		throw new ApiError(502, `malformed ${door} answer: ${key} ${v.summarize(parsed.issues)}`);
	return parsed.output;
}

/** Append the `dataset` selector to a params bag when a non-default dataset is
 *  active or the spec names one. */
function datasetParam(spec?: SearchSpec): string | null {
	if (spec?.dataset) return spec.dataset;
	return activeView().datasetParam();
}

function appendCommonSearchParams(
	out: { append(name: string, value: string): void },
	spec: SearchSpec,
): void {
	if (spec.rerank) out.append('rerank', 'true');
	if (spec.rerank && spec.rerankN !== undefined) out.append('rerank_n', String(spec.rerankN));
	if (spec.weight !== undefined) out.append('weight', String(spec.weight));
	if (spec.qVec) out.append('q_vec', spec.qVec);
	if (spec.where) out.append('where', spec.where);
	if (spec.prefilter === false) out.append('prefilter', 'false');
	// Descriptor-declared filterable fields, marshalled by their own names.
	for (const [field, value] of Object.entries(spec.filters ?? {})) {
		if (value) out.append(field, value);
	}
	if (spec.topic) out.append('topic', spec.topic);
	const ds = datasetParam(spec);
	if (ds) out.append('dataset', ds);
	// Beside `dataset`, on the ONE seam both the GET and the multipart POST go through — adding it to
	// only one of them is how an image search would quietly query a different table than a text one.
	// Mirrors `datasetParam`: an explicit spec value wins, else the module-level selection the app
	// set from the URL. Both halves of one selection therefore travel by the same route.
	const tbl = spec.table ?? activeTable();
	if (tbl) out.append('table', tbl);
	// REPEATED, one per corpus — the service reads `?corpus=a&corpus=b` and fuses by rank. Appending
	// them here rather than at a call site keeps all three parts of one selection (dataset, table,
	// fan-out) travelling together; the one that travels alone is the one that gets forgotten.
	for (const id of fanoutCorpora()) out.append('corpus', id);
}

/** Run a search. POST + multipart when an image is attached; GET otherwise. The answer is one Arrow IPC
 *  stream of hits in both shapes, with the row table's own column types. */
export async function search(spec: SearchSpec, fetcher: Fetcher = apiFetch): Promise<Rows> {
	const n = String(spec.n ?? 30);
	const mode = spec.mode ?? 'fts';

	if (spec.image) {
		const fd = new FormData();
		fd.append('image', spec.image);
		if (spec.q) fd.append('q', spec.q);
		fd.append('n', n);
		fd.append('mode', mode);
		appendCommonSearchParams(fd, spec);
		const r = await fetcher(apiUrl('/api/search'), { method: 'POST', body: fd });
		return rowsOf(r);
	}

	const params = new URLSearchParams({ q: spec.q, n, mode });
	if (spec.fuzziness) params.append('fuzziness', String(spec.fuzziness));
	if (spec.phrase) params.append('phrase', 'true');
	appendCommonSearchParams(params, spec);
	const r = await fetcher(apiUrl(`/api/search?${params}`));
	return rowsOf(r);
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

// Bounded LRU of in-flight/resolved chunk sets (immutable per doc, heavy
// payload) so re-opening any row in the same doc is instant.
const MAX_DOC_CHUNKS = 50;
const docChunksCache = new Map<string, Promise<DocChunks>>();

/** A document's chunks, ordered by declared start. Lazy-fetched when a row
 *  opens so playback past the selected chunk still has its aligned track. */
export async function getDocChunks(docId: string, fetcher: Fetcher = apiFetch): Promise<DocChunks> {
	const suffix = datasetSuffix();
	const fetchOnce = async (): Promise<DocChunks> => {
		const r = await fetcher(apiUrl(`/api/doc-chunks/${encodeURIComponent(docId)}${suffix}`));
		const rows = await rowsOf(r);
		return { doc_id: rows.meta('doc_id') ?? docId, rows };
	};
	if (fetcher !== apiFetch) return fetchOnce();
	const cacheKey = `${activeView().id}/${docId}`;
	const cached = docChunksCache.get(cacheKey);
	if (cached) {
		docChunksCache.delete(cacheKey);
		docChunksCache.set(cacheKey, cached);
		return cached;
	}
	const p: Promise<DocChunks> = fetchOnce().catch((e: unknown) => {
		if (docChunksCache.get(cacheKey) === p) docChunksCache.delete(cacheKey);
		throw e;
	});
	docChunksCache.set(cacheKey, p);
	if (docChunksCache.size > MAX_DOC_CHUNKS) {
		const oldest = docChunksCache.keys().next().value;
		if (oldest !== undefined) docChunksCache.delete(oldest);
	}
	return p;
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
	const r = await fetcher(
		apiUrl(`/api/diarization/${encodeURIComponent(docId)}${datasetSuffix()}`),
	);
	const rows = await rowsOf(r);
	const turns = turnsOf(rows);
	return {
		built: rows.meta('built') === 'true',
		doc_id: rows.meta('doc_id') ?? docId,
		turns,
		speakers: [...new Set(turns.speaker)].sort(),
	};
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

async function listingOf(r: Response, door: string): Promise<ListingPage> {
	const rows = await rowsOf(r);
	const page = metaOf(rows, 'page', ListingPageSchema, door);
	return { total: page.total, page: page.page, rows };
}

export type DocumentsResponse = ListingPage;

export async function listDocuments(
	page = 1,
	perPage = 24,
	fetcher: Fetcher = apiFetch,
): Promise<DocumentsResponse> {
	const suffix = activeView().datasetParam();
	const ds = suffix ? `&dataset=${encodeURIComponent(suffix)}` : '';
	const r = await fetcher(apiUrl(`/api/documents?page=${page}&per_page=${perPage}${ds}`));
	return listingOf(r, '/api/documents');
}

/** One document's display fields by its key, as the gallery lists it: what names an item opened from a link, which
 *  carries its key alone. */
export async function getDocument(docId: string, fetcher: Fetcher = apiFetch): Promise<Document> {
	const suffix = activeView().datasetParam();
	const ds = suffix ? `?dataset=${encodeURIComponent(suffix)}` : '';
	const r = await fetcher(apiUrl(`/api/documents/${encodeURIComponent(docId)}${ds}`));
	const rows = await rowsOf(r);
	if (rows.length === 0) throw new ApiError(404, `no document ${docId}`);
	return rows.row(0);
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
	const r = await fetcher(apiUrl(`/api/rows?page=${page}&per_page=${perPage}${ds}`));
	return listingOf(r, '/api/rows');
}

// ── Filterable columns ───────────────────────────────────────────────────
const ColumnSchema = v.object({ name: v.string(), type: v.string() });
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

/** Fetch + parse one dataset's descriptor and wrap it in a DatasetView. */
export async function getDatasetView(
	datasetId: string,
	isDefault: boolean,
	fetcher: Fetcher = apiFetch,
): Promise<DatasetView> {
	const r = await fetcher(apiUrl(`/api/datasets/${encodeURIComponent(datasetId)}/descriptor`));
	if (!r.ok) throw await apiErrorFrom(r);
	// Parse directly (not via asJson) so the value keeps the schema's OUTPUT type,
	// where `.default()`-ed fields are required — the DatasetView ctor's shape.
	const descriptor = v.parse(DatasetDescriptorSchema, await r.json());
	return new DatasetViewClass(descriptor).withDatasetParam(isDefault);
}

// ── Row-media URL helpers (identity arity from the active view) ──────────────
export const thumbnailUrl = (row: Row): string => activeView().thumbnailUrl(row);
export const chunkFrameUrl = (row: Row): string => activeView().frameUrl(row);
export const mediaUrl = (row: Row): string => activeView().mediaUrl(row);

// ── Embedding Atlas ───────────────────────────────────────────────────────
/** The projection spaces the atlas can render — names come from the descriptor
 *  (`declared.atlas[].name`), so this is `string`, not a fixed corpus set. */
export type AtlasSpace = string;

const AtlasStatusSchema = v.object({
	projected: v.boolean(),
	rows: v.pipe(v.number(), v.integer()),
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

/** Decoded point arrays for a space. Identity keys beyond the doc key and the
 *  categorical colour channels are keyed by name (descriptor-driven), so no
 *  corpus column appears in the type. */
export interface AtlasPoints {
	count: number;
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
	/** Non-doc identity key columns (e.g. the 2nd/3rd key field) by field name. */
	keys: Record<string, number[]>;
	/** Categorical colour channels (language/topic/…) by channel name. */
	channels: Record<string, DictColumn>;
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

/** Fetch the point arrays for a space as one Apache Arrow IPC stream. Identity
 *  keys (minus the doc key) and the declared channels are read by name from the
 *  active view, so the reader names no corpus column. */
export async function getAtlasPoints(
	space: AtlasSpace,
	fetcher: Fetcher = apiFetch,
): Promise<AtlasPoints> {
	const view = activeView();
	const ds = view.datasetParam();
	const dsq = ds ? `&dataset=${encodeURIComponent(ds)}` : '';
	const url = apiUrl(`/api/atlas/points?space=${encodeURIComponent(space)}&v=6${dsq}`);

	const load = async (): Promise<AtlasPoints> => {
		const r = await fetcher(url);
		if (!r.ok) throw await apiErrorFrom(r);
		return parseAtlasPoints(r, view, space);
	};

	// An injected fetcher means a test or a probe: never serve it a memo, or a stub returning 502 would be
	// handed a cached success and the test would assert nothing.
	return fetcher === apiFetch ? atlasMemo.run(url, load) : load();
}

/** Three projections: enough that toggling between spaces is free — the measured waste — without letting a
 *  session accumulate multi-megabyte payloads it will not look at again. `&v=6` in the URL is the schema
 *  token, so bumping it invalidates every entry at once and no eviction message is needed. */
const atlasMemo = new UrlMemo<AtlasPoints>(3);

async function parseAtlasPoints(
	r: Response,
	view: ReturnType<typeof activeView>,
	space: AtlasSpace,
): Promise<AtlasPoints> {
	return decodeAtlasPoints(new Uint8Array(await r.arrayBuffer()), view, space);
}

/** Decode the viewer's `/api/atlas/points` Arrow IPC stream for `space` of `view`: the float16 bits and
 *  their decoded coordinates, the identity keys, the stable row ids, the cluster codes and the declared
 *  channels. Throws an {@link ApiError} on a payload missing what the map needs. */
export function decodeAtlasPoints(
	bytes: Uint8Array,
	view: ReturnType<typeof activeView>,
	space: AtlasSpace,
): AtlasPoints {
	const table = tableFromIPC(bytes);
	const md = table.schema.metadata;

	const count = Number(md.get('count') ?? table.numRows);
	const spaceMeta = md.get('space');
	const docFilesMeta = md.get('docFiles');

	const doc = dictColumn(table.getChild('doc'));
	if (!doc) throw new ApiError(502, 'malformed /api/atlas/points payload: no doc column');

	const xBits = u16Column(table.getChild('x'));
	const yBits = u16Column(table.getChild('y'));

	// Non-doc identity key columns, by field name.
	const keys: Record<string, number[]> = {};
	for (const field of view.keyFields) {
		if (field === view.docKeyField) continue;
		const col = table.getChild(field);
		if (col) keys[field] = numberColumn(col);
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

/** Full row for one point (detail pane + playback), looked up by identity keys. */
export async function getAtlasChunk(
	keys: (string | number)[],
	fetcher: Fetcher = apiFetch,
): Promise<Row> {
	const path = keys.map((k) => encodeURIComponent(String(k))).join('/');
	const r = await fetcher(apiUrl(`/api/atlas/chunk/${path}${datasetSuffix()}`));
	const rows = await rowsOf(r);
	if (rows.length === 0) throw new ApiError(404, `no row ${keys.join('/')}`);
	return rows.row(0);
}

/** Full rows for a selection, addressed by stable Lance `_rowid` (up to 1000 of them per lasso), as columns. */
export async function getAtlasChunks(rowids: number[], fetcher: Fetcher = apiFetch): Promise<Rows> {
	const ds = activeView().datasetParam();
	const url = ds ? `/api/atlas/chunks?dataset=${encodeURIComponent(ds)}` : '/api/atlas/chunks';
	const r = await fetcher(apiUrl(url), {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ rowids }),
	});
	return rowsOf(r);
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
const ENTITY_ID_RE = /^[0-9a-f]{16}$/;

export function isEntityId(id: string): boolean {
	return ENTITY_ID_RE.test(id);
}

export const GraphStatusSchema = v.object({
	built: v.boolean(),
	entities: v.pipe(v.number(), v.integer()),
	relations: v.pipe(v.number(), v.integer()),
	mentions: v.pipe(v.number(), v.integer()),
	videos: v.pipe(v.number(), v.integer()),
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
export function decodeCypher(bytes: Uint8Array): GraphCypherResponse {
	const rows = readRows(bytes);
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

export async function searchGraphEntities(
	q: string,
	fetcher: Fetcher = apiFetch,
): Promise<GraphSearchResponse> {
	const ds = activeView().datasetParam();
	const dsq = ds ? `&dataset=${encodeURIComponent(ds)}` : '';
	const rows = await rowsOf(
		await fetcher(apiUrl(`/api/graph/search?q=${encodeURIComponent(q)}${dsq}`)),
	);
	// The match list is a DOM list: one object per match it shows.
	return {
		built: rows.meta('built') === 'true',
		matches: Array.from({ length: rows.length }, (_, i) => ({
			entity_id: text(rows, 'entity_id', i),
			name: text(rows, 'name', i),
			entity_type: text(rows, 'entity_type', i),
			mention_count: count(rows, 'mention_count', i),
			videos: count(rows, 'videos', i),
		})),
	};
}

export interface GraphEntity {
	entity_id: string;
	name: string;
	entity_type: string;
	mention_count: number;
}

/** A clip carries its doc id + time span + body text plus a display title; the title's source column is the
 *  dataset's (graph_presets.clip_title_column). */
export interface GraphClip {
	chunk_id: string;
	doc_id: string;
	title: string;
	start: number;
	end: number;
	text: string;
}

export interface GraphNeighbor {
	entity_id: string;
	name: string;
	entity_type: string;
	direction: 'out' | 'in';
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
	clips: GraphClip[];
	neighbors: GraphNeighbor[];
	cooccur: GraphCooccur[];
}

/** Each row of `rows` as `make` builds it: the entity panel lists them as DOM. */
const listed = <T>(rows: Rows, make: (i: number) => T): T[] =>
	Array.from({ length: rows.length }, (_, i) => make(i));

export async function getGraphEntity(
	entityId: string,
	fetcher: Fetcher = apiFetch,
): Promise<GraphEntityResponse> {
	if (!isEntityId(entityId)) throw new ApiError(400, `invalid entity id: ${entityId}`);
	const door = '/api/graph/entity';
	const parts = await partsOf(
		await fetcher(apiUrl(`/api/graph/entity/${encodeURIComponent(entityId)}${datasetSuffix()}`)),
	);
	const entity = partOf(parts, 'entity', door);
	const clips = partOf(parts, 'clips', door);
	const neighbors = partOf(parts, 'neighbors', door);
	const cooccur = partOf(parts, 'cooccur', door);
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
		clips: listed(clips, (i) => ({
			chunk_id: text(clips, 'chunk_id', i),
			doc_id: text(clips, 'doc_id', i),
			title: text(clips, 'title', i),
			start: count(clips, 'start', i),
			end: count(clips, 'end', i),
			text: text(clips, 'text', i),
		})),
		neighbors: listed(neighbors, (i) => ({
			entity_id: text(neighbors, 'entity_id', i),
			name: text(neighbors, 'name', i),
			entity_type: text(neighbors, 'entity_type', i),
			direction: text(neighbors, 'direction', i) === 'in' ? 'in' : 'out',
			description: text(neighbors, 'description', i),
		})),
		cooccur: listed(cooccur, (i) => ({
			entity_id: text(cooccur, 'entity_id', i),
			name: text(cooccur, 'name', i),
			shared: count(cooccur, 'shared', i),
		})),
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
	if (entityId !== undefined) {
		if (!isEntityId(entityId)) throw new ApiError(400, `invalid entity id: ${entityId}`);
		params.set('entity_id', entityId);
	}
	const ds = activeView().datasetParam();
	if (ds) params.set('dataset', ds);
	const door = '/api/graph/subgraph';
	const parts = await partsOf(await fetcher(apiUrl(`/api/graph/subgraph?${params}`)));
	return {
		built: builtOf(parts),
		nodes: graphNodesOf(partOf(parts, 'nodes', door)),
		edges: graphEdgesOf(partOf(parts, 'edges', door)),
	};
}
