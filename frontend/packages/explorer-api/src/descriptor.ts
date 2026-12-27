/**
 * Dataset descriptor — the schema-agnostic contract the whole UI renders from.
 *
 * The backend (`GET /api/datasets/{id}/descriptor`) merges *discovered* facts
 * (tables, column types, vector dims, indexes) with *declared* semantic roles
 * (identity, media binding, display, search wiring, atlas spaces,
 * capabilities). These zod schemas describe THAT envelope — never a corpus's
 * column names — so the same build renders any dataset.
 *
 * :class:`DatasetView` wraps a parsed descriptor with typed accessors
 * (`rowKey`, `title`, `body`, search modes, …). Components read
 * rows through it instead of hardcoding field names.
 */

import type { Row } from '@workbench/arrow/rows';
import * as v from 'valibot';

// ─────────────────────────────────────────────────────────────────────
// Descriptor envelope (mirrors services/common/lancekit/descriptor.py)
// ─────────────────────────────────────────────────────────────────────

const int = () => v.pipe(v.number(), v.integer());

const ColumnInfoSchema = v.object({
	name: v.string(),
	arrow_type: v.string(),
	nullable: v.boolean(),
	vector_dim: v.optional(v.nullable(int()), null),
	is_blob: v.optional(v.boolean(), false),
});
export type ColumnInfo = v.InferOutput<typeof ColumnInfoSchema>;

const TableInfoSchema = v.object({
	name: v.string(),
	row_count: int(),
	version: int(),
	columns: v.array(ColumnInfoSchema),
	indexes: v.array(
		v.object({
			name: v.string(),
			index_type: v.string(),
			columns: v.array(v.string()),
			positions: v.optional(v.nullable(v.boolean()), null),
		}),
	),
});
export type TableInfo = v.InferOutput<typeof TableInfoSchema>;

const IdentitySchema = v.object({
	key_fields: v.pipe(v.array(v.string()), v.minLength(1)),
	doc_key: v.string(),
	doc_key_pattern: v.optional(v.string(), '.*'),
});

const DocumentBindingSchema = v.object({
	table: v.string(),
	media_blob: v.string(),
	kind: v.optional(v.nullable(v.picklist(['image', 'audio', 'video'])), null),
	mime: v.optional(v.nullable(v.string()), null),
	thumbnail: v.optional(v.nullable(v.string()), null),
	thumbnail_mime: v.optional(v.nullable(v.string()), null),
});

const TimeBindingSchema = v.object({ start: v.string(), end: v.string() });

const MetadataFieldSchema = v.object({ field: v.string(), label: v.string() });

const DisplaySchema = v.object({
	title: v.optional(v.array(v.string()), []),
	body: v.optional(v.nullable(v.string()), null),
	caption: v.optional(v.nullable(v.string()), null),
	metadata: v.optional(v.array(MetadataFieldSchema), []),
});

const VectorBindingSchema = v.object({
	table: v.string(),
	column: v.string(),
	dim: int(),
	query_encoder: v.string(),
	caption_source: v.optional(v.nullable(v.string()), null),
});

const SearchSchema = v.object({
	/** Stable key the `?table=` selector uses. `default` for a corpus declaring one. */
	name: v.optional(v.string(), 'default'),
	row_table: v.string(),
	fts: v.optional(
		v.nullable(
			v.object({
				table: v.string(),
				column: v.string(),
			}),
		),
		null,
	),
	vectors: v.optional(v.record(v.string(), VectorBindingSchema), {}),
	filterable: v.optional(v.array(v.string()), []),
	rerank: v.optional(v.boolean(), false),
});

const AtlasChannelSchema = v.object({
	name: v.string(),
	column: v.optional(v.nullable(v.string()), null),
	broadest_prefix: v.optional(v.nullable(v.string()), null),
});

const AtlasSpaceSchema = v.object({
	name: v.string(),
	x: v.string(),
	y: v.string(),
	/** The column its points are grouped by; null where it groups them by none. */
	cluster: v.optional(v.nullable(v.string()), null),
	table: v.string(),
	channels: v.optional(v.array(AtlasChannelSchema), []),
	/** Those of its channels that say what the points are about, the broadest first. */
	topics: v.optional(v.array(v.string()), []),
});
export type SearchDecl = v.InferOutput<typeof SearchSchema>;
export type AtlasSpaceDecl = v.InferOutput<typeof AtlasSpaceSchema>;

const column = v.optional(v.nullable(v.string()), null);

/** One node type of the dataset's graph: a table whose rows are its nodes, and the columns they are read by. */
const GraphNodesSchema = v.object({
	label: v.string(),
	table: v.string(),
	key: v.string(),
	name: column,
	type: column,
	rank: column,
	/** Its nodes are passages of the documents, which locate the others and are not drawn. */
	passage: v.optional(
		v.nullable(
			v.object({
				document: v.string(),
				text: v.string(),
				start: column,
				end: column,
				title: column,
			}),
		),
		null,
	),
});

/** One relationship type between two node types: a table naming a node of each by its key. */
const GraphRelationshipsSchema = v.object({
	type: v.string(),
	table: v.string(),
	source: v.string(),
	target: v.string(),
	source_key: v.string(),
	target_key: v.string(),
	kind: column,
	description: column,
});

/** The graph a dataset's description states (`workbench.lancekit.descriptor.GraphBinding`). */
export const GraphDeclSchema = v.object({
	nodes: v.array(GraphNodesSchema),
	relationships: v.optional(v.array(GraphRelationshipsSchema), []),
});
export type GraphNodesDecl = v.InferOutput<typeof GraphNodesSchema>;
export type GraphRelationshipsDecl = v.InferOutput<typeof GraphRelationshipsSchema>;
export type GraphDecl = v.InferOutput<typeof GraphDeclSchema>;

const DeclaredSchema = v.looseObject({
	identity: IdentitySchema,
	document: v.optional(v.nullable(DocumentBindingSchema), null),
	time: v.optional(v.nullable(TimeBindingSchema), null),
	display: v.optional(DisplaySchema, {}),
	/** The DEFAULT searchable table. The service still serves it beside `searches` for exactly this
	 *  reason — dropping it from the wire to add the list would have broken every zone at once. */
	search: v.optional(v.nullable(SearchSchema), null),
	/** EVERY searchable table this corpus exposes, in declaration order; the first is the default.
	 *  Absent on a service that predates the list, which is why `searchTables` falls back to `search`. */
	searches: v.optional(v.array(SearchSchema), []),
	atlas: v.optional(v.array(AtlasSpaceSchema), []),
	capabilities: v.optional(v.record(v.string(), v.string()), {}),
	/** What stands beside the pictures its `frames` capability names, in their table. */
	frames: v.optional(v.nullable(v.object({ thumbnail: column })), null),
	graph: v.optional(v.nullable(GraphDeclSchema), null),
	/** The embeddings its rows are told apart in, read as what an item is compared by where no search declares any. */
	sampling: v.optional(
		v.nullable(v.looseObject({ embeddings: v.optional(v.nullable(v.looseObject({})), null) })),
		null,
	),
});

/** What is wrong with the tables in each role left out, by its path: in words ("body is not in chunks"), the columns at
 *  fault where that is what is wrong, and whether its table was made again under its name. */
export const FaultsSchema = v.record(
	v.string(),
	v.object({ text: v.string(), columns: v.array(v.string()), made_again: v.boolean() }),
);
export type Faults = v.InferOutput<typeof FaultsSchema>;

export const DatasetDescriptorSchema = v.object({
	id: v.string(),
	tables: v.record(v.string(), TableInfoSchema),
	declared: DeclaredSchema,
	/** The roles of the description that its tables do not hold, by the path the editor names each with, and why:
	 *  `declared` is without them. */
	left_out: v.optional(v.record(v.string(), v.string()), {}),
	/** What is wrong with the tables in each, for a place that names the role itself. */
	faults: v.optional(FaultsSchema, {}),
});
export type DatasetDescriptor = v.InferOutput<typeof DatasetDescriptorSchema>;

export const DatasetSummarySchema = v.object({
	id: v.string(),
	tables: v.optional(v.record(v.string(), v.object({ row_count: int(), version: int() })), {}),
	capabilities: v.optional(v.array(v.string()), []),
});
/** The viewer's listing: every declared source, each with the datasets the reader can see in it. */
export const DatasetsResponseSchema = v.object({
	sources: v.array(v.object({ name: v.string(), datasets: v.array(DatasetSummarySchema) })),
});

// ─────────────────────────────────────────────────────────────────────
// Row envelope — the ranking + alignments contract, NOT corpus columns
// ─────────────────────────────────────────────────────────────────────

const WordSchema = v.object({
	text: v.string(),
	start: v.number(),
	end: v.number(),
	score: v.optional(v.number()),
});
export type Word = v.InferOutput<typeof WordSchema>;

export const AlignmentSchema = v.object({
	start: v.number(),
	end: v.number(),
	text: v.string(),
	duration: v.optional(v.number()),
	score: v.optional(v.number()),
	words: v.optional(v.array(WordSchema)),
});
export type Alignment = v.InferOutput<typeof AlignmentSchema>;

/** `value` with its null members left out, at any depth: in the word timings a table holds, a null is a value not given. */
const withoutNulls = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(withoutNulls);
	if (typeof value !== 'object' || value === null) return value;
	const given = Object.entries(value).filter(([, member]) => member !== null);
	return Object.fromEntries(given.map(([name, member]) => [name, withoutNulls(member)]));
};

/**
 * A row's word alignments, read when the row is opened: its `alignments` cell, which a dataset's table holds
 * as JSON text or as a list of structs; none where the answer carries no such column. A cell that does not
 * hold alignments is none, never a thrown render.
 */
export function alignmentsOf(row: Row): Alignment[] {
	const raw = row['alignments'];
	if (raw === null || raw === undefined || raw === '') return [];
	let value: unknown = raw;
	if (typeof raw === 'string') {
		try {
			value = JSON.parse(raw);
		} catch {
			return [];
		}
	}
	const parsed = v.safeParse(v.array(AlignmentSchema), withoutNulls(value));
	return parsed.success ? parsed.output : [];
}

/** The search modes a dataset supports, derived from its declared bindings.
 *  The named literals are the corpus's current roles; the `(string & {})` arm
 *  keeps the type open so a dataset can declare a vector space under ANY key
 *  (e.g. `audio`) and have it flow through as a mode without a type edit. */
export type SearchMode =
	| 'fts'
	| 'semantic'
	| 'visual'
	| 'scene'
	| 'scene_fts'
	| 'hybrid'
	| 'all'
	| (string & {});

/** One declared embedding space, treated uniformly regardless of what it embeds.
 *  `onRowTable` is the ONLY behavioural distinction (direct search vs a frame
 *  table ranked-then-joined) — derived from the binding, not the role name. */
export interface VectorSpace {
	key: string;
	table: string;
	column: string;
	dim: number;
	encoder: string;
	captionSource: string | null;
	onRowTable: boolean;
}

const COSINE_DISTANCE_MAX = 2;

/** One comparable relevance number for a row (higher = better), or null when it carries no
 *  ranking signal. THE one copy (#96): this rule and its constant lived verbatim here (as a
 *  `DatasetView` method) AND in api.ts — a change to how hybrid/semantic scores compare had to be
 *  made twice or the list and the table disagreed. It sits beside the schema because the constant
 *  is a property of the embedding distance, not of the transport. */
export function relevanceOf(row: Row, mode?: SearchMode): number | null {
	switch (mode) {
		case 'fts':
		case 'scene_fts':
			return row._score ?? null;
		case 'semantic':
		case 'visual':
			return row._distance != null ? COSINE_DISTANCE_MAX - row._distance : null;
		case 'hybrid':
			return row._relevance_score ?? null;
		case 'scene':
			return null;
		default:
			if (row._rrf != null) return row._rrf;
			if (row._relevance_score != null) return row._relevance_score;
			if (row._score != null) return row._score;
			if (row._distance != null) return COSINE_DISTANCE_MAX - row._distance;
			return null;
	}
}

// ─────────────────────────────────────────────────────────────────────
// DatasetView — typed accessors over a parsed descriptor
// ─────────────────────────────────────────────────────────────────────

/** A time stamp, ISO 8601 text, as a cell writes it: a space for its `T`, and its zone named. */
export const momentText = (iso: string): string =>
	iso.replace('T', ' ').replace(/(\+00:00|Z)$/, ' UTC');

/** A length of time as a cell writes it. */
export const lengthText = (seconds: string): string => `${seconds} s`;

/** What a cell of a column of `type` holds, on one line; null for nothing, and for bytes, which are no words. */
function lineOf(value: unknown, type: string | null): string | null {
	if (value === null || value === undefined || value instanceof Uint8Array) return null;
	const text = String(value);
	if (type?.startsWith('timestamp') === true) return momentText(text);
	return type?.startsWith('duration') === true ? lengthText(text) : text;
}

/** A number from a row's cell: a 64-bit integer's text or `BigInt` converted, exact below 2^53. */
function num(value: unknown): number | null {
	const n = typeof value === 'bigint' ? Number(value) : value;
	return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

/** The column a row states its own length in, in seconds, where its dataset has one. */
const LENGTH_FIELD = 'duration';

/** What `said`, by the path of a role, says of those whose paths begin with one of `roles`, each once. */
function saidOf(said: Readonly<Record<string, string>>, roles: readonly string[]): string | null {
	const reasons = Object.entries(said)
		.filter(([path]) => roles.some((role) => path.startsWith(role)))
		.map(([, why]) => why);
	return reasons.length === 0 ? null : [...new Set(reasons)].join('; ');
}

export class DatasetView {
	/** The columns an item is named by wherever one is, in the services' order (`Identity.item_fields`): its document's
	 *  first, then the rest of its key as declared. */
	readonly keyFields: string[];

	constructor(readonly descriptor: DatasetDescriptor) {
		const { doc_key, key_fields } = descriptor.declared.identity;
		this.keyFields = [doc_key, ...key_fields.filter((field) => field !== doc_key)];
	}

	get id(): string {
		return this.descriptor.id;
	}

	private get declared() {
		return this.descriptor.declared;
	}

	// ── identity ──────────────────────────────────────────────────────
	get docKeyField(): string {
		return this.declared.identity.doc_key;
	}

	/** Stable per-row identity key ({@link keyFields} joined). */
	rowKey(row: Row): string {
		return this.keyFields.map((k) => String(row[k] ?? '')).join('|');
	}

	docId(row: Row): string {
		return String(row[this.docKeyField] ?? '');
	}

	/** The parts of a unit's key as a task carries it: each of {@link keyFields}, percent-encoded. */
	keyPath(row: Row): string[] {
		return this.keyFields.map((k) => encodeURIComponent(String(row[k] ?? '')));
	}

	// ── display ───────────────────────────────────────────────────────
	/** The Arrow type of the column a row's `field` is read from: the item table's, else the first table's that holds it. */
	typeOf(field: string): string | null {
		const { tables } = this.descriptor;
		const items = tables[this.declared.search?.row_table ?? ''];
		for (const table of items === undefined
			? Object.values(tables)
			: [items, ...Object.values(tables)]) {
			const held = table.columns.find((column) => column.name === field);
			if (held) return held.arrow_type;
		}
		return null;
	}

	/** What `row` holds in `field`, on one line; null where it holds nothing. */
	text(row: Row, field: string): string | null {
		return lineOf(row[field], this.typeOf(field));
	}

	/** First non-empty declared title field, else the doc id. */
	title(row: Row): string {
		for (const field of this.declared.display.title) {
			const value = this.text(row, field);
			if (value) return value;
		}
		return this.docId(row);
	}

	get bodyField(): string | null {
		return this.declared.display.body;
	}

	body(row: Row): string {
		return this.bodyField ? (this.text(row, this.bodyField) ?? '') : '';
	}

	get captionField(): string | null {
		return this.declared.display.caption;
	}

	caption(row: Row): string | null {
		return this.captionField ? this.text(row, this.captionField) : null;
	}

	/** Declared metadata fields (field + human label) for cards / meta panels. */
	get metadataFields(): { field: string; label: string }[] {
		return this.declared.display.metadata;
	}

	/** The TITLE fields this corpus declares, in preference order.
	 *
	 *  Exposed because `title()` cannot answer "does this corpus have a title at all" — it falls back
	 *  to the doc id, so a caller asking it gets a string either way. A surface that renders a Title
	 *  COLUMN needs the distinction: with nothing declared, that column repeats the id in a second
	 *  place, which costs width and implies the data is missing rather than never declared.
	 *  (`declared` is private, and reaching around it from a zone is what forced this getter.) */
	get titleFields(): string[] {
		return this.declared.display.title;
	}

	/** Resolved metadata rows for one hit (absent/empty values dropped). */
	metadata(row: Row): { field: string; label: string; value: string }[] {
		const out: { field: string; label: string; value: string }[] = [];
		for (const { field, label } of this.metadataFields) {
			const value = this.text(row, field);
			if (value) out.push({ field, label, value });
		}
		return out;
	}

	/** {@link metadata} as a line beside the item's title says it: without a value that only repeats the title, nor the
	 *  length again where a clock beside it (`timed`) says that. */
	facts(row: Row, timed: boolean): { field: string; label: string; value: string }[] {
		const title = this.title(row);
		return this.metadata(row).filter(
			(fact) => fact.value !== title && !(timed && fact.field === LENGTH_FIELD),
		);
	}

	// ── time ──────────────────────────────────────────────────────────
	get hasTime(): boolean {
		return this.declared.time !== null;
	}

	time(row: Row): { start: number; end: number } | null {
		const t = this.declared.time;
		if (!t) return null;
		const start = num(row[t.start]);
		const end = num(row[t.end]);
		return start === null || end === null ? null : { start, end };
	}

	duration(row: Row): number | null {
		const d = num(row[LENGTH_FIELD]);
		if (d !== null) return d;
		const t = this.time(row);
		return t ? t.end - t.start : null;
	}

	// ── search ────────────────────────────────────────────────────────
	/** The search the page is on; for a name the dataset does not declare the default's, where the service refuses the
	 *  search by that name. */
	get #search(): SearchDecl | null {
		return this.searchTable(activeTable()) ?? this.defaultSearchTable;
	}

	/** The columns the default search may be narrowed by, which are those the viewer reads of an atlas's points. */
	get filterFields(): string[] {
		return this.defaultSearchTable?.filterable ?? [];
	}

	/** Whether a search by words leaves the titles out: it reads one column of the search the page is on, and that is none
	 *  of them, so a word that stands in a title alone is not found. */
	get leavesTitlesOut(): boolean {
		const fts = this.searchTable(activeTable())?.fts;
		return fts != null && this.titleFields.length > 0 && !this.titleFields.includes(fts.column);
	}

	/** Whether a phrase can be searched for: a text index that keeps no word positions cannot find one. */
	get findsPhrases(): boolean {
		const fts = this.searchTable(activeTable())?.fts;
		if (fts == null) return false;
		const indexes = this.descriptor.tables[fts.table]?.indexes ?? [];
		return !indexes.some((i) => i.columns.includes(fts.column) && i.positions === false);
	}

	/** Every embedding space of the search the page is on, uniform — text/pixel/audio all alike. The
	 *  only per-space behaviour (direct vs frame-join) rides on `onRowTable`. */
	get vectorSpaces(): VectorSpace[] {
		const search = this.#search;
		if (!search) return [];
		return Object.entries(search.vectors).map(([key, b]) => ({
			key,
			table: b.table,
			column: b.column,
			dim: b.dim,
			encoder: b.query_encoder,
			captionSource: b.caption_source,
			onRowTable: b.table === search.row_table,
		}));
	}

	/** Whether the dataset declares vectors its items can be compared by, as the viewer picks them for an item's
	 *  neighbours (`workbench.lancekit.nearest.similarity_binding`): its default search's, else its sampling's. */
	get comparesItems(): boolean {
		const { vectors } = this.defaultSearchTable ?? {};
		return Object.keys(vectors ?? {}).length > 0 || this.declared.sampling?.embeddings != null;
	}

	/** The modes the search bar should offer, derived GENERICALLY from the
	 *  declared bindings: fts + one mode per embedding space (by its own key,
	 *  whatever it is) + a `_fts` variant for spaces with a caption source +
	 *  hybrid/all composites. A dataset that declares a new embedding key gets a
	 *  new mode with no code change here. */
	get searchModes(): SearchMode[] {
		const search = this.#search;
		if (!search) return [];
		// Only spaces the search box can actually drive: text- or image-encoder
		// spaces. A space with a foreign query encoder (e.g. an audio voiceprint) is
		// served by its own capability, not this box, and the backend would 400 a
		// text query against it — so it's not offered as a mode.
		const queryable = this.vectorSpaces.filter(
			(s) => s.encoder === 'text' || s.encoder === 'image',
		);
		const modes: SearchMode[] = [];
		if (search.fts != null) modes.push('fts');
		for (const s of queryable) modes.push(s.key);
		for (const s of queryable) if (s.captionSource) modes.push(`${s.key}_fts`);
		// Hybrid fuses FTS + a text vector on ONE table, so it needs a text-encoder
		// space on the row table; offer it only when that exists.
		const hasRowTextSpace = queryable.some((s) => s.encoder === 'text' && s.onRowTable);
		if (search.fts != null && hasRowTextSpace) modes.push('hybrid');
		if (modes.length > 1) modes.push('all');
		return modes;
	}

	hasMode(mode: SearchMode): boolean {
		return this.searchModes.includes(mode);
	}

	/** One comparable relevance number (higher = better), or null if unranked — delegates to the
	 *  module-level rule so the method and the free function cannot disagree. */
	relevanceOf(row: Row, mode?: SearchMode): number | null {
		return relevanceOf(row, mode);
	}

	// ── media ─────────────────────────────────────────────────────────
	get hasMedia(): boolean {
		return this.declared.document !== null;
	}

	/** A corpus whose items are its rows: it declares a row table and no document (a corpus of texts), so it is
	 *  browsed by its rows (`GET /api/rows`), not by documents it has none of. */
	get itemsAreRows(): boolean {
		return this.declared.document === null && this.declared.search !== null;
	}

	/** What KIND of media the corpus holds, from its own declaration.
	 *
	 *  `hasMedia` only answers "is there a document binding", which is true for a page-image corpus
	 *  as much as for video, so a consumer that branches on it alone hands a PNG to a `<video>` and
	 *  gets `MEDIA_ERR_SRC_NOT_SUPPORTED`. The descriptor declares the kind in `document.kind`;
	 *  `document.mime` names the COLUMN holding each row's media type, not a type.
	 *
	 *  `time` (start/end columns) is the fallback for a corpus that declares no kind: only a TIMED
	 *  corpus declares it, so it resolves to playable rather than to a still. One described with times its
	 *  tables hold no more (`left_out`) is timed still: a renamed column makes no film a picture. */
	get mediaKind(): 'video' | 'audio' | 'image' | 'none' {
		const doc = this.declared.document;
		if (doc === null) return 'none';
		if (doc.kind !== null) return doc.kind;
		const timed = this.declared.time !== null || 'search.time' in this.descriptor.left_out;
		return timed ? 'video' : 'image';
	}

	/** True when the corpus is time-based, i.e. a transport/timeline is meaningful. */
	get isPlayable(): boolean {
		const kind = this.mediaKind;
		return kind === 'video' || kind === 'audio';
	}

	get hasThumbnail(): boolean {
		return this.declared.document?.thumbnail != null;
	}

	/** Whether a list shows its rows by a picture: a document's thumbnail, a row's own frame, or a still image itself. */
	get hasPreview(): boolean {
		return this.hasThumbnail || this.hasCapability('frames') || this.mediaKind === 'image';
	}

	/** What a tile shows of a row's frame: its thumbnail where the dataset declares frame thumbnails, else the frame itself.
	 *  The viewer answers a frame thumbnail's link with the frame where that row holds none. */
	get frameTileRole(): 'frame_thumbnail' | 'frame' {
		return this.declared.frames?.thumbnail == null ? 'frame' : 'frame_thumbnail';
	}

	// ── capabilities ──────────────────────────────────────────────────
	hasCapability(name: string): boolean {
		return name in this.declared.capabilities;
	}

	/** The graph the dataset's description states, or null where it states none. */
	get graph(): GraphDecl | null {
		return this.declared.graph;
	}

	/** Why the roles whose paths begin with one of `roles` were left out of the description, each reason once, or null
	 *  where none was (`left_out`): a dataset that declares no such role answers null too. */
	whyWithout(...roles: string[]): string | null {
		return saidOf(this.descriptor.left_out, roles);
	}

	/** {@link whyWithout} for a place that names the role itself: what is wrong with the tables alone. */
	faultOf(...roles: string[]): string | null {
		const said = Object.entries(this.descriptor.faults).map(([path, { text }]) => [path, text]);
		return saidOf(Object.fromEntries(said), roles);
	}

	/**
	 * The version of the corpus's ROW table — an item's provenance when it is sent for labelling.
	 *
	 * `publish.py` records this into the publish plan's `dataset_versions`, so an item sent without
	 * one leaves the published artifact unable to say which version of the corpus it describes.
	 *
	 * An ACCESSOR rather than something each sender computes: it was computed inline in the explorer
	 * and not at all in the annotator, which is exactly how two senders come to disagree about one
	 * contract.
	 */
	get rowTableVersion(): number | null {
		const table = this.defaultSearchTable?.row_table;
		return table ? (this.descriptor.tables[table]?.version ?? null) : null;
	}

	// ── searchable tables ─────────────────────────────────────────────
	/**
	 * Every searchable table this corpus declares, in declaration order.
	 *
	 * Falls back to the single `search` block, which is what a service predating the list serves and
	 * what every descriptor on disk still says. Without the fallback a corpus would look UNSEARCHABLE
	 * to the picker the moment it was read from an older service — the failure would be an empty
	 * table list, which reads as "this corpus has nothing" rather than "I am talking to an old API".
	 */
	get searchTables(): SearchDecl[] {
		if (this.declared.searches.length > 0) return this.declared.searches;
		return this.declared.search ? [this.declared.search] : [];
	}

	/** The default searchable table — the first declared — or null for an unsearchable corpus. */
	get defaultSearchTable(): SearchDecl | null {
		return this.searchTables[0] ?? null;
	}

	/**
	 * One declared table by name; `null` for a name this corpus does not declare.
	 *
	 * Null rather than a fall-back to the default, matching the service: a search that quietly
	 * answered from a different table than the one asked for is a wrong answer, not a lenient one.
	 */
	searchTable(name: string | null): SearchDecl | null {
		if (name === null) return this.defaultSearchTable;
		return this.searchTables.find((s) => s.name === name) ?? null;
	}

	// ── atlas ─────────────────────────────────────────────────────────
	get atlasSpaces(): AtlasSpaceDecl[] {
		return this.declared.atlas;
	}

	atlasSpace(name: string): AtlasSpaceDecl | null {
		return this.atlasSpaces.find((s) => s.name === name) ?? null;
	}

	/** The categorical channel output-names an atlas space ships (for legends). */
	atlasChannels(name: string): string[] {
		return this.atlasSpace(name)?.channels.map((c) => c.name) ?? [];
	}

	// ── dataset selector (non-default datasets ride a `?dataset=` param) ──
	private isDefault = true;

	/** Mark this view as a non-default dataset so the reads made for it carry `?dataset=`. */
	withDatasetParam(isDefault: boolean): this {
		this.isDefault = isDefault;
		return this;
	}

	datasetParam(): string | null {
		return this.isDefault ? null : this.id;
	}
}

// ─────────────────────────────────────────────────────────────────────
// Active view — the app sets this once after loading the default dataset,
// so pure helpers (hitKey, the `?dataset=` param) stay descriptor-driven without
// threading a view through every caller.
// ─────────────────────────────────────────────────────────────────────

let _active: DatasetView | null = null;

/**
 * Every view the app has loaded, by dataset id.
 *
 * The active view is enough while one corpus fills the screen. It stops being enough the moment
 * results from two corpora share a list: display fields, media kind and capabilities are all
 * per-corpus, so a renderer reading the ACTIVE view would describe every row as if it came from
 * whichever corpus happened to be selected — silently, since the rows still render.
 *
 * A map rather than a second singleton, because a fused result set can carry hits from N corpora at
 * once and each of them has to be resolvable at the same time.
 */
const _views = new Map<string, DatasetView>();

export function setActiveView(view: DatasetView): void {
	_active = view;
	registerView(view);
}

/** Make a view resolvable by `viewForHit` without making it the active one. */
export function registerView(view: DatasetView): void {
	_views.set(view.id, view);
}

/**
 * The view a HIT should be rendered through.
 *
 * `_dataset` is stamped on every hit by the search service. A hit that carries none — a single-corpus
 * result from before the stamp, or a synthetic row — falls back to the active view, which is exactly
 * what every renderer used unconditionally before this existed. So the fallback is not a guess: it
 * reproduces the previous behaviour precisely for the case where that behaviour was correct.
 *
 * Returns the ACTIVE view when the named corpus has not been loaded. That is the honest floor: the
 * alternative is throwing mid-render on a list that is otherwise fine, and a hit is not the place to
 * discover that a descriptor fetch failed.
 */
export function viewForHit(hit: Row): DatasetView {
	const id = typeof hit._dataset === 'string' ? hit._dataset : null;
	const found = id === null ? null : (_views.get(id) ?? null);
	return found ?? activeView();
}

export function activeViewOrNull(): DatasetView | null {
	return _active;
}

/**
 * The searchable TABLE selected within the active view — `null` for the corpus's default.
 *
 * A module-level singleton beside `_active`, and deliberately the same shape: `dataset` already
 * reaches the request layer this way (`datasetParam()`), so threading a table through every call
 * site instead would leave the two halves of one selection travelling by different routes — and the
 * one that got forgotten would be silent. It is set from the URL by the app's descriptor store,
 * because this package must not read `location` (it renders under SSR).
 */
let _activeTable: string | null = null;

export function setActiveTable(name: string | null): void {
	_activeTable = name;
}

export function activeTable(): string | null {
	return _activeTable;
}

/** The active dataset view. Throws if the descriptor hasn't loaded yet — call
 *  sites run after the app-root descriptor fetch resolves. */
export function activeView(): DatasetView {
	if (_active === null) throw new Error('dataset descriptor not loaded');
	return _active;
}
