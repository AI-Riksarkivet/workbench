/**
 * Typed client for the schema-agnostic FastAPI backend.
 *
 * A control answer (a descriptor, a status, a tree) is JSON, validated here so backend drift surfaces as
 * a clean error. A data answer (hits, a page of rows, a document's rows, the graph) is Arrow IPC with the
 * table's own column types (`docs/design/data-path.md` §5), read into columns by `./arrow.ts`; nothing
 * here names a corpus's columns. Per-row field access goes through the {@link DatasetView} (see
 * `$lib/descriptor`), which every renderer reads instead of hardcoding fields.
 */

import { Table, type Vector } from 'apache-arrow';
import * as v from 'valibot';

import { cellValue, Rows } from './arrow';
import { store, type Entry } from './store';
import { chunksOf, readAllChunks, type Box, type ChunkRef } from './chunks';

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
export { cellValue, Rows } from './arrow';
export { ChunkReader, overlaps, type Box, type ChunkRef } from './chunks';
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
		const url = apiUrl('/api/search');
		// A file is no address: each image search is an answer of its own.
		const r = await fetcher(url, { method: 'POST', body: fd });
		return (await answerOf('search', r, url, `image#${Date.now()}`)).rows;
	}

	const params = new URLSearchParams({ q: spec.q, n, mode });
	if (spec.fuzziness) params.append('fuzziness', String(spec.fuzziness));
	if (spec.phrase) params.append('phrase', 'true');
	appendCommonSearchParams(params, spec);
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

/** What the atlas's manifest says of a space (`GET /api/atlas/points`, `docs/design/data-path.md` §8.3): its chunks,
 *  the points in all, each channel's labels in the order every chunk's codes are read against, and the box every point
 *  lies in. */
export interface AtlasManifest {
	space?: string;
	count: number;
	chunks: ChunkRef[];
	labels: Record<string, string[]>;
	box: Box;
}

const LabelsSchema = v.record(v.string(), v.array(v.string()));

/** The atlas's manifest of `space`, read once per entry. */
export function atlasManifestOf(entry: Entry): AtlasManifest {
	return entry.derive('atlas-manifest', ({ rows }) => {
		const chunks = chunksOf(rows);
		const count = Number(rows.meta('count') ?? 0);
		if (!Number.isInteger(count) || count < 0)
			throw new ApiError(502, `malformed /api/atlas/points manifest: count ${rows.meta('count')}`);
		const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
		for (const c of chunks) {
			if (!c.box) continue;
			box.minX = Math.min(box.minX, c.box.minX);
			box.minY = Math.min(box.minY, c.box.minY);
			box.maxX = Math.max(box.maxX, c.box.maxX);
			box.maxY = Math.max(box.maxY, c.box.maxY);
		}
		const space = rows.meta('space');
		return {
			...(space ? { space } : {}),
			count,
			chunks,
			labels: metaOf(rows, 'labels', LabelsSchema, '/api/atlas/points'),
			box: Number.isFinite(box.minX) ? box : { minX: 0, minY: 0, maxX: 1, maxY: 1 },
		};
	});
}

/** The float16 bits of NaN: a point not yet arrived has no position. */
const F16_NAN = 0x7e00;

/**
 * A space's points as its chunks arrive: one array per column for every point the manifest counts, each chunk written
 * at its place in the manifest's order (the points before it in the manifest come first, whichever chunk arrived
 * first), so a point's index is the same however its chunks arrived and the same as the whole table's scan order. Each
 * chunk's own dictionaries are read against the manifest's labels (a channel) or one list of the docs seen
 * (`docs`, `docFiles`), so a code means one thing across chunks.
 */
export class AtlasAssembly {
	readonly manifest: AtlasManifest;
	readonly #view: ReturnType<typeof activeView>;
	readonly #space: AtlasSpace;
	readonly #at = new Map<string, number>();
	readonly #filled = new Set<string>();
	readonly #docIndex = new Map<string, number>();
	readonly #labelIndex: Record<string, Map<string, number>> = {};
	readonly #points: AtlasPoints;
	#hasRowid = false;
	#hasCluster = false;

	constructor(manifest: AtlasManifest, view: ReturnType<typeof activeView>, space: AtlasSpace) {
		this.manifest = manifest;
		this.#view = view;
		this.#space = space;
		let at = 0;
		for (const chunk of manifest.chunks) {
			this.#at.set(chunk.id, at);
			at += chunk.rows;
		}
		const n = manifest.count;
		const keys: Record<string, number[]> = {};
		for (const field of view.keyFields)
			if (field !== view.docKeyField) keys[field] = new Array<number>(n).fill(Number.NaN);
		const channels: Record<string, DictColumn> = {};
		for (const [name, labels] of Object.entries(manifest.labels)) {
			channels[name] = { codes: new Int32Array(n).fill(-1), labels: [...labels] };
			this.#labelIndex[name] = new Map(labels.map((label, i) => [label, i]));
		}
		this.#points = {
			count: n,
			x: new Float32Array(n).fill(Number.NaN),
			y: new Float32Array(n).fill(Number.NaN),
			xBits: new Uint16Array(n).fill(F16_NAN),
			yBits: new Uint16Array(n).fill(F16_NAN),
			docs: [],
			doc: new Int32Array(n).fill(-1),
			docFiles: [],
			rowid: new Array<number>(n).fill(Number.NaN),
			cluster: new Int32Array(n).fill(-1),
			keys,
			channels,
			loaded: new Uint8Array(n),
			...(manifest.space ? { space: manifest.space } : {}),
		};
	}

	/** The bytes its arrays hold (counted with the manifest's entry). */
	get bytes(): number {
		const p = this.#points;
		const n = p.count;
		return (
			n * (4 + 4 + 2 + 2 + 4 + 8 + 4 + 1) +
			Object.keys(p.keys).length * n * 8 +
			Object.keys(p.channels).length * n * 4
		);
	}

	/** Whether the chunk `id` has been written. */
	has(id: string): boolean {
		return this.#filled.has(id);
	}

	/** Write `chunk`'s points (its entry, `/api/atlas/points/{chunk}`) at its place: the range of indices it filled, or
	 *  null where it was written already or is not the manifest's. */
	add(chunk: ChunkRef, entry: Entry): [number, number] | null {
		const at = this.#at.get(chunk.id);
		if (at === undefined || this.#filled.has(chunk.id)) return null;
		const part = decodeAtlasPoints(entry.rows.table, this.#view, this.#space);
		if (part.count !== chunk.rows)
			throw new ApiError(
				502,
				`malformed /api/atlas/points chunk: ${part.count} points where the manifest lists ${chunk.rows}`,
			);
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
			const into = (p.keys[field] ??= new Array<number>(p.count).fill(Number.NaN));
			for (let i = 0; i < part.count; i++) into[at + i] = values[i]!;
		}
		for (const [name, column] of Object.entries(part.channels)) {
			const into = p.channels[name];
			const index = this.#labelIndex[name];
			if (!into || !index) continue;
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
		p.loaded!.fill(1, at, at + part.count);
		this.#filled.add(chunk.id);
		return [at, at + part.count];
	}

	/** The points as they stand: a new value over the same arrays, so a view that compares what it was given sees each
	 *  arrival (its typed arrays are new views onto the same buffers). */
	points(): AtlasPoints {
		const p = this.#points;
		const channels: Record<string, DictColumn> = {};
		for (const [name, column] of Object.entries(p.channels))
			channels[name] = { codes: column.codes.subarray(0), labels: [...column.labels] };
		const out: AtlasPoints = {
			...p,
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
}

/** The assembly of `space`'s points over the manifest `entry`: one per manifest, shared by every view of it and counted
 *  with its entry. */
export function atlasAssemblyOf(
	entry: Entry,
	view: ReturnType<typeof activeView>,
	space: AtlasSpace,
): AtlasAssembly {
	return entry.derive(
		`atlas-assembly ${view.id} ${space}`,
		() => new AtlasAssembly(atlasManifestOf(entry), view, space),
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
	const url = apiUrl(`/api/graph/entity/${encodeURIComponent(entityId)}${datasetSuffix()}`);
	return (await answerOf('graph-entity', await fetcher(url), url)).derive(
		'graph-entity',
		graphEntityOf,
	);
}

function graphEntityOf(parts: Entry): GraphEntityResponse {
	const door = '/api/graph/entity';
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
	const url = apiUrl(`/api/graph/subgraph?${params}`);
	const entry = await answerOf('graph-subgraph', await fetcher(url), url);
	return entry.derive('graph-subgraph', (parts) => ({
		built: builtOf(parts),
		nodes: graphNodesOf(partOf(parts, 'nodes', door)),
		edges: graphEdgesOf(partOf(parts, 'edges', door)),
	}));
}
