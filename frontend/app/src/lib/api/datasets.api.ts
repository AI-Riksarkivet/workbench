/**
 * The datasets the deployment's sources show the reader, and any table's rows: the viewer's
 * `GET /api/datasets` (grouped by source, with what could not be listed; it opens no dataset, so a
 * dataset the reader has not opened comes without its facts), `GET /api/datasets/{id}/summary` (one
 * dataset opened for the list: its facts, or why it cannot be opened, answered 200), `GET /api/datasets/{id}`
 * (one dataset's facts as its page reads them: its source, tables, whether it carries a workbench
 * descriptor and whether it may be annotated; a 404 for one that cannot be opened), `GET /api/datasets/{id}/versions`
 * (each table's latest version, which the page's status bar compares the versions it reads at with), and the plain table's `GET /api/datasets/{id}/tables/{table}/rows` and `.../rows/{rowid}`,
 * read from the table's schema alone and answered as Arrow with the table's own column types; a described dataset's row is
 * read the same way by its key (`GET /api/row`); and `GET /api/datasets/{id}/schema` (its tables and how they connect,
 * from their metadata alone). A lakehouse is read as the person, whose refusal is final; any
 * other source is read with no token. A dataset's descriptor is read through the explorer's client
 * (`explore.api.ts`'s `datasetView`).
 */
import * as v from 'valibot';
import { error } from '@sveltejs/kit';
import { query, stored } from '#lib/reads.svelte.ts';
import type { Rows } from '@workbench/arrow/rows';
import type { Entry } from '@workbench/arrow/store';
import { RefusedFilter } from '@workbench/explorer-api';
import { FaultsSchema } from '@workbench/explorer-api/descriptor';
import { answerEntry, readBytes, readJSON, type ApiResult } from './client.ts';
import { serviceUrl } from './services.ts';
import {
	askFilters,
	COLUMN_KINDS,
	FILTER_OPERATORS,
	type RowFilter,
} from '@workbench/explorer-api/row-filters';
import { turns } from '#lib/turns.ts';
import { descriptorRevisionQuery } from './descriptor-revision.ts';
import { forgetOtherVersions, reading, withVersions } from './reading.ts';

const TableFacts = v.object({ row_count: v.number(), version: v.number(), n_columns: v.number() });

const SOURCE_KINDS = ['sjobod', 'namespace', 'tables'] as const;

/** What opening a dataset read of it: the list carries it for a dataset the reader has opened, and
 *  `datasetSummary` reads it for one they have not. */
const ListedFacts = v.object({
	stamped: v.boolean(),
	tables: v.record(v.string(), TableFacts),
	capabilities: v.array(v.string()),
	problem: v.nullable(v.string()),
	unreadable: v.record(v.string(), v.string()),
	/** What its descriptor says it is: the media its items are, the documents' column its pictures are signed by where
	 *  it has any, and whether it has an atlas; null for a plain table. */
	shown: v.nullable(
		v.object({
			kind: v.nullable(v.picklist(['image', 'audio', 'video', 'text'])),
			pictures_by: v.nullable(v.string()),
			atlas: v.boolean(),
		}),
	),
});

const DatasetSummary = v.object({
	id: v.string(),
	source: v.string(),
	/** The tables its namespace lists. */
	tables: v.array(v.string()),
	read_only: v.nullable(v.string()),
	/** Null until the reader opens the dataset: the listing opens none. */
	facts: v.nullable(ListedFacts),
	/** Why the dataset cannot be opened (nothing in it to read, or the catalog refuses every table's rows),
	 *  once the reader's last open found it so. */
	unopenable: v.nullable(v.string()),
});
export type DatasetSummary = v.InferOutput<typeof DatasetSummary>;

/** One dataset opened for the list: its facts, or why it cannot be opened. */
const OpenedSummary = v.object({
	facts: v.nullable(ListedFacts),
	unopenable: v.nullable(v.string()),
});
export type OpenedSummary = v.InferOutput<typeof OpenedSummary>;

const Unlisted = v.object({ id: v.string(), reason: v.string() });

const SourceListing = v.object({
	name: v.string(),
	kind: v.picklist(SOURCE_KINDS),
	title: v.string(),
	datasets: v.array(DatasetSummary),
	unlisted: v.array(Unlisted),
	truncated: v.boolean(),
	/** Why the source is listed only as far as it answered, when it is ("it did not answer within 5 s"): the
	 *  viewer keeps the list's deadline well inside a read's timeout, so the sources that answered are shown. */
	unanswered: v.nullable(v.string()),
});
export type SourceListing = v.InferOutput<typeof SourceListing>;

const DatasetsSchema = v.object({ sources: v.array(SourceListing) });

const ColumnInfo = v.object({
	name: v.string(),
	arrow_type: v.string(),
	nullable: v.boolean(),
	vector_dim: v.nullish(v.number()),
	is_blob: v.optional(v.boolean(), false),
});

const TableInfo = v.object({
	name: v.string(),
	row_count: v.number(),
	version: v.number(),
	/** When that version was committed, which with its number names it (`TableAt`, `./reading.ts`). */
	committed_at: v.string(),
	columns: v.array(ColumnInfo),
	indexes: v.array(
		v.object({ name: v.string(), index_type: v.string(), columns: v.array(v.string()) }),
	),
	/** Whether a row keeps its Lance row id when it is written again; where not, an id names a row at its version alone. */
	stable_row_ids: v.optional(v.boolean(), false),
});
export type TableInfo = v.InferOutput<typeof TableInfo>;

const DatasetFacts = v.object({
	id: v.string(),
	source: v.string(),
	kind: v.picklist(SOURCE_KINDS),
	stamped: v.boolean(),
	/** Who declared its descriptor (the deployment's file, its writer's stamp, or a person), when it has one. */
	declared_by: v.nullish(v.picklist(['file', 'stamp', 'person']), null),
	tables: v.record(v.string(), TableInfo),
	capabilities: v.array(v.string()),
	problem: v.nullable(v.string()),
	unreadable: v.record(v.string(), v.string()),
	read_only: v.nullable(v.string()),
	/** Why no published labels can be shown on its items, or null where they may be asked for (`./labels.api.ts`). */
	labels_off: v.nullish(v.string(), null),
	/** What a set-up of a table's views can name (the widest vector the viewer projects). */
	setup_limits: v.object({ vector_max_dim: v.number() }),
	/** The moment the tables are read as of, where the page's address names one (`?asof=`, `factsAsOf`). */
	as_of: v.optional(
		v.nullable(
			v.object({
				table: v.string(),
				version: v.number(),
				committed_at: v.string(),
				tag: v.nullable(v.string()),
				/** The tables no version of which fits that moment: first written `later`, so read at the first, or its
				 *  version of then `removed` by cleanup, so read at the nearest left. */
				unmatched: v.record(v.string(), v.picklist(['later', 'removed'])),
			}),
		),
		null,
	),
	/** The roles of the description left out, by the path the description's form answers each by, with why: what it names
	 *  its tables do not hold at the versions answered here, or hold as another kind of value. */
	left_out: v.optional(v.record(v.string(), v.string()), {}),
});
export type AsOf = NonNullable<v.InferOutput<typeof DatasetFacts>['as_of']>;
export type DatasetFacts = v.InferOutput<typeof DatasetFacts>;

const ColumnView = v.object({
	name: v.string(),
	arrow_type: v.string(),
	kind: v.picklist(COLUMN_KINDS),
	sortable: v.boolean(),
	text_search: v.boolean(),
	similar: v.boolean(),
	dim: v.nullable(v.number()),
	/** What a filter may ask of the column, by its type; the viewer decides. */
	operators: v.optional(v.array(v.picklist(FILTER_OPERATORS)), []),
});
export type ColumnView = v.InferOutput<typeof ColumnView>;

/** Where a page of a plain table stands, and its columns: the answer's `page` metadata. */
const PageMeta = v.looseObject({
	table: v.string(),
	qualified: v.string(),
	version: v.number(),
	committed_at: v.string(),
	columns: v.array(ColumnView),
	total: v.number(),
	counted: v.optional(v.boolean(), true),
	offset: v.number(),
	limit: v.number(),
	/** The columns whose cells this answer did not read: a plain binary column, a vector in a page, nested values too
	 *  large to answer together, one Lance cannot read. */
	unread: v.optional(v.array(v.string()), []),
	/** The column that holds what each row was ranked by, for a search or a ranking. */
	ranked_by: v.nullish(v.string(), null),
});

/** One page of a plain table (or one row's detail): where it stands, its columns' kinds, and its rows as the
 *  answer's columns (`_rowid`, every column with the type Lance read it as, `_score` or `_distance` for a search
 *  or a ranking). The table builds each row it shows from these columns. */
export interface PlainPage {
	table: string;
	qualified: string;
	version: number;
	committed_at: string;
	columns: ColumnView[];
	total: number;
	/** False where a filter's scan stopped at the page: more rows follow, and `total` is the least there are. */
	counted: boolean;
	offset: number;
	limit: number;
	unread: ReadonlySet<string>;
	rows: Rows;
	/** Each row's Lance row id (a `uint64` on the wire; Lance's row ids are below 2^53). */
	rowids: Float64Array;
	/** Each row's full-text score or distance, for a search or a ranking; null otherwise. */
	scores: Float64Array | null;
	/** The answer's `page` metadata as it came, for what a door adds beside the envelope (a node's `extent`). */
	meta: Record<string, unknown>;
}

/** A plain table's Arrow answer read: its `page` metadata against its envelope, and its columns; made once per entry. */
export function plainPageOf(entry: Entry): PlainPage {
	return entry.derive('plain-page', ({ rows }) => plainPage(rows));
}

function plainPage(rows: Rows): PlainPage {
	const parsed = v.safeParse(PageMeta, rows.metaJson('page'));
	if (!parsed.success) {
		error(502, `the viewer answered a page without its envelope: ${v.summarize(parsed.issues)}`);
	}
	const meta = parsed.output;
	return {
		table: meta.table,
		qualified: meta.qualified,
		version: meta.version,
		committed_at: meta.committed_at,
		columns: meta.columns,
		total: meta.total,
		counted: meta.counted,
		offset: meta.offset,
		limit: meta.limit,
		unread: new Set(meta.unread),
		rows,
		rowids: rows.numbers('_rowid'),
		scores: meta.ranked_by === null ? null : rows.numbers(meta.ranked_by),
		meta,
	};
}

/** What one page of a plain table asks. */
export interface RowsQuery {
	offset: number;
	limit: number;
	sort: string | null;
	order: 'asc' | 'desc';
	/** A full-text query, over the first column with a full-text index. */
	q: string | null;
	/** Rank by similarity to this row (Lance's row id) on the first column with a vector index. */
	near: number | null;
	/** What every row must meet, together with the search, the ranking or the sort. */
	filters: readonly RowFilter[];
}

/** A failed read as the page shows it: SvelteKit's `error`, with the service's own status and detail
 *  (0, unreachable, reads as 503). */
export function orFail<T>(result: ApiResult<T>): T {
	if (result.ok) return result.data;
	const filter = v.safeParse(RefusedFilter, result.extensions?.filter);
	error(result.status === 0 ? 503 : result.status, {
		message: result.detail,
		...(filter.success && { filter: filter.output }),
	});
}

const datasetPath = (id: string): string => `/api/datasets/${encodeURIComponent(id)}`;

export const fetchDatasets = query(async () =>
	orFail(await readJSON(serviceUrl('viewer', '/api/datasets'), DatasetsSchema, 'the viewer')),
);

/** One dataset opened for the list: a dataset that cannot be opened answers why, not a failed request. */
export const datasetSummary = query(v.string(), async (id) =>
	orFail(
		await readJSON(serviceUrl('viewer', `${datasetPath(id)}/summary`), OpenedSummary, 'the viewer'),
	),
);

/** How many pictures a dataset's cover shows. */
const COVER_PICTURES = 3;

/** How many covers are read at once: a gallery opened on many datasets asks the viewer for a few at a time. */
const COVERS_AT_ONCE = 4;
const coverTurn = turns(COVERS_AT_ONCE);

/** The documents a dataset's cover shows, by the key their thumbnails are signed by (`shown.pictures_by`): the first
 *  few of its documents, one page of the viewer's own listing, asked once the card nears the window and only of a
 *  dataset the list has opened (`docs/design/data-path.md` §1.6 counts what a cover costs). */
export const coverDocuments = stored(
	'unchecked',
	({ dataset, by }: { dataset: string; by: string }): Promise<string[]> =>
		coverTurn(async () => {
			const params = new URLSearchParams({ dataset, page: '1', per_page: String(COVER_PICTURES) });
			const url = serviceUrl('viewer', `/api/documents?${params}`);
			const entry = answerEntry('cover', url, orFail(await readBytes(url, 'the viewer')));
			return entry.derive('cover', ({ rows }) =>
				rows.has(by) ? rows.texts(by).filter((key) => key !== null) : [],
			);
		}),
);

/** The datasets this page life has read at their tables' latest versions (a Refresh, or the facts read when the reader
 *  came back and the viewer held the dataset no more). Every later facts and descriptor read of one asks for the latest
 *  too: another replica may still hold the reader's open at older versions, and a read answered from it would take the
 *  page back behind what it was refreshed to. So the catalog is asked on every such read, and only for these datasets. */
const readAtLatest = new Set<string>();

/** Whether the facts and descriptor reads of `id` ask for each table's latest version (`readAtLatest`). */
export const readsAtLatest = (id: string): boolean => readAtLatest.has(id);

/** The facts' address: at the versions the reader's open of the dataset holds, which asks the catalog nothing, or with
 *  `latest` at each table's latest version, on whichever replica answers. */
function factsPath(id: string, latest: boolean): string {
	const path = datasetPath(id) + descriptorRevisionQuery(id);
	if (!latest) return path;
	return `${path}${path.includes('?') ? '&' : '?'}latest=true`;
}

/** One dataset's facts; the dataset's page reads them first, and its descriptor only when it has one. They are the
 *  versions the reader's open holds (a dataset opened now is at its latest), so a page's open asks the catalog nothing,
 *  and the status bar asks for newer versions shortly after (`#lib/dock/newer-versions.svelte.ts`); a dataset this page
 *  life has read at the latest is read at the latest again (`readAtLatest`). */
export const datasetFacts = query(v.string(), async (id) =>
	orFail(
		await readJSON(
			serviceUrl('viewer', factsPath(id, readsAtLatest(id))),
			DatasetFacts,
			'the viewer',
		),
	),
);

/** One dataset's facts as it was when a version of one table was written (`asof`, as the page's address names it:
 *  `<table>@<version>@<commit time>` or `<table>@<tag>`): every table at the version of that moment
 *  (`viewer.services.history`). A version or a tag gone is a 410. */
export const factsAsOf = query(
	v.object({ id: v.string(), asof: v.string() }),
	async ({ id, asof }) => {
		const path = factsPath(id, readsAtLatest(id));
		return orFail(
			await readJSON(
				serviceUrl(
					'viewer',
					`${path}${path.includes('?') ? '&' : '?'}asof=${encodeURIComponent(asof)}`,
				),
				DatasetFacts,
				'the viewer',
			),
		);
	},
);

const TableHistory = v.object({
	table: v.string(),
	/** Newest first. */
	versions: v.array(
		v.object({
			version: v.number(),
			committed_at: v.string(),
			rows: v.number(),
			/** The rows it holds more than the version before it; null where there is none to compare with. */
			gained: v.nullable(v.number()),
			/** What was done, by Lance's own name (`Append`, `Delete`, …). */
			operation: v.nullable(v.string()),
			/** What it did to the indexes, which Lance names `CreateIndex` whichever it was. */
			indexes: v.nullable(v.picklist(['built', 'dropped', 'renewed'])),
			author: v.nullable(v.string()),
			run_id: v.nullable(v.string()),
			job: v.nullable(v.string()),
		}),
	),
	/** The versions of the page that Lance cannot read, newest first. */
	unreadable: v.array(v.number()),
	next_page: v.nullable(v.string()),
	tags: v.array(v.object({ name: v.string(), version: v.number() })),
	tags_cut: v.number(),
	/** Whether the source says who wrote a version. */
	provenance: v.picklist(['recorded', 'not_kept', 'unanswered']),
});
export type TableHistory = v.InferOutput<typeof TableHistory>;
export type HistoryVersion = TableHistory['versions'][number];

/** A page of a table's versions and its tags, read as the reader (`GET /api/datasets/{id}/history`); `page` is what the
 *  page before it answered, null for the newest. */
export const tableHistory = query(
	v.object({ dataset: v.string(), table: v.string(), page: v.nullable(v.string()) }),
	async ({ dataset, table, page }) => {
		const params = new URLSearchParams({ table, ...(page === null ? {} : { page }) });
		return orFail(
			await readJSON(
				serviceUrl('viewer', `${datasetPath(dataset)}/history?${params}`),
				TableHistory,
				'the viewer',
			),
		);
	},
);

/** Read the dataset's facts again at each table's latest version (`?latest=true`): the status bar's Refresh, which lands
 *  on the newest versions whichever replica answers. From here on every facts and descriptor read of the dataset in
 *  this page life asks for the latest (`readAtLatest`), so none answers versions older than these. Every holder of
 *  `datasetFacts(id)` sees the answer. */
export function refreshFactsAtLatest(id: string): Promise<void> {
	readAtLatest.add(id);
	return datasetFacts(id).refresh();
}

/** The dataset's facts as the viewer answers them now, at each table's latest version, outside the page's reads:
 *  nothing holds the answer and no page is moved by it. Opens the dataset for the reader on the replica that answers,
 *  as any read does, and from here on its reads ask for the latest (`readAtLatest`). */
export async function factsNow(id: string): Promise<ApiResult<DatasetFacts>> {
	readAtLatest.add(id);
	return readJSON(serviceUrl('viewer', factsPath(id, true)), DatasetFacts, 'the viewer');
}

const DatasetVersions = v.object({
	/** Each table at the version its store holds now, and when that version was committed. */
	tables: v.record(v.string(), v.object({ version: v.number(), committed_at: v.string() })),
	/** The tables the check could not answer, each with why: not reached before its deadline, or not read. */
	unchecked: v.record(v.string(), v.string()),
	/** Whether the viewer holds the dataset open for the reader. A check opens nothing and is no read (the reader's
	 *  sessions go when only it asks), so a dataset no longer held answers no tables and `held` false. */
	held: v.boolean(),
});
export type DatasetVersions = v.InferOutput<typeof DatasetVersions>;

/** Each table of a dataset at its latest version, asked as the reader (`GET /api/datasets/{id}/versions`): what the
 *  page compares the versions it reads at with. Not a cached read: each call asks, and the answer is kept by nobody. */
export async function datasetVersions(id: string): Promise<ApiResult<DatasetVersions>> {
	return readJSON(
		serviceUrl('viewer', `${datasetPath(id)}/versions`),
		DatasetVersions,
		'the viewer',
	);
}

/** How long a filtered page is waited for: the viewer reads one for up to 15 s (`workbench.lancekit.scans.FILTER_SECONDS`). */
export const FILTERED_TIMEOUT_MS = 20_000;

/** The query string one page of rows asks with: a search, a similarity ranking, or a sort, and the filters. */
function rowsParams(rows: RowsQuery): URLSearchParams {
	const params = new URLSearchParams({ offset: String(rows.offset), limit: String(rows.limit) });
	if (rows.q) params.set('q', rows.q);
	else if (rows.near !== null) params.set('near', String(rows.near));
	else if (rows.sort) {
		params.set('sort', rows.sort);
		params.set('order', rows.order);
	}
	askFilters(params, rows.filters);
	return params;
}

/** One page of a table's rows, from its schema alone, at the version the page reads the table at (its facts'): a
 *  version written since is read only once the page is refreshed, with every other read of the page. */
export const tableRows = stored(
	'unchecked',
	async ({
		dataset,
		table,
		rows,
		version,
	}: {
		dataset: string;
		table: string;
		rows: RowsQuery;
		/** The version as a read names it (`writtenVersion`). */
		version: string;
	}) => {
		const params = rowsParams(rows);
		params.set('version', version);
		const url = serviceUrl(
			'viewer',
			`${datasetPath(dataset)}/tables/${encodeURIComponent(table)}/rows?${params}`,
		);
		const init = rows.filters.length > 0 ? { timeoutMs: FILTERED_TIMEOUT_MS } : {};
		return plainPageOf(
			answerEntry('table-rows', url, orFail(await readBytes(url, 'the viewer', init))),
		);
	},
);

/** A table's columns, with what a filter may ask of each: a page's own, read with the least of one. */
export const tableColumns = (of: { dataset: string; table: string; version: string }) =>
	tableRows({
		...of,
		rows: { offset: 0, limit: 1, sort: null, order: 'asc', q: null, near: null, filters: [] },
	});

/** One row in full, at the version its page was read at. */
export const tableRow = stored(
	'unchecked',
	async ({
		dataset,
		table,
		rowid,
		version,
	}: {
		dataset: string;
		table: string;
		rowid: number;
		version: string;
	}) => {
		const url = serviceUrl(
			'viewer',
			`${datasetPath(dataset)}/tables/${encodeURIComponent(table)}/rows/${rowid}?version=${encodeURIComponent(version)}`,
		);
		return rowOf(url);
	},
);

/** One row in full, as either row door answers it: its page of one, and the media type each blob cell's bytes sniff as,
 *  where they sniff as anything. */
export type RowDetail = PlainPage & { media: Record<string, string> };

async function rowOf(url: string): Promise<RowDetail> {
	const entry = answerEntry('table-row', url, orFail(await readBytes(url, 'the viewer')));
	return entry.derive('table-row', () => {
		const page = plainPageOf(entry);
		const media = v.safeParse(v.record(v.string(), v.string()), page.rows.metaJson('media'));
		return { ...page, media: media.success ? media.output : {} };
	});
}

/** A described dataset's row in full, by the key a hit, an atlas point or a link carries (`GET /api/row`): `key` a value
 *  for each of its view's `keyFields`, `search` the declared search whose rows it names (null for the default). Read at the
 *  versions its page reads (`at`, `reading.at(dataset)`, which the address names), so a row held at others is not it. */
export const rowByKey = stored(
	'unchecked',
	async ({
		dataset,
		key,
		search,
	}: {
		dataset: string;
		key: readonly string[];
		search: string | null;
		at: string;
	}) => {
		const params = new URLSearchParams({ dataset });
		if (search !== null) params.set('table', search);
		for (const value of key) params.append('key', value);
		return rowOf(serviceUrl('viewer', `/api/row?${params}`));
	},
);

const SchemaField = v.object({
	name: v.string(),
	/** Arrow's name of the type, cut to 256 characters (ending in an ellipsis) where a deep struct's is longer. */
	arrow_type: v.string(),
	nullable: v.boolean(),
	vector_dim: v.nullable(v.number()),
	is_blob: v.boolean(),
	text: v.boolean(),
});
export type SchemaField = v.InferOutput<typeof SchemaField>;

const SchemaIndex = v.object({
	name: v.string(),
	index_type: v.string(),
	/** How a vector index is built, by Lance's own name (`IVF_PQ`). */
	method: v.nullable(v.string()),
	columns: v.array(v.string()),
	language: v.nullable(v.string()),
	metric: v.nullable(v.string()),
	/** The table's live rows the index covers, and those appended since it was built or last optimized. */
	indexed_rows: v.number(),
	unindexed_rows: v.number(),
});
export type SchemaIndex = v.InferOutput<typeof SchemaIndex>;

const SCHEMA_ROLES = [
	'documents',
	'items',
	'vectors',
	'atlas',
	'frames',
	'turns',
	'topics',
	'entities',
	'relationships',
	'mentions',
	'passages',
	'scores',
	'embeddings',
] as const;

const Played = v.object({
	role: v.picklist(SCHEMA_ROLES),
	/** The search's or the atlas space's name, for a role a description may declare several of. */
	name: v.nullable(v.string()),
	/** What each column named does in the role (`key`, `document_key`, `media`, `full_text`, …). */
	columns: v.record(v.string(), v.array(v.string())),
	/** The suggestion's, where no description applies. */
	suggested: v.boolean(),
});

const SchemaTable = v.object({
	name: v.string(),
	version: v.number(),
	committed_at: v.string(),
	row_count: v.number(),
	fragments: v.number(),
	deleted_rows: v.number(),
	/** When Lance's compaction rewrites a fragment, by the table's own settings or its defaults: the rows it fills one to,
	 *  and the share of its rows past which their deletion has it rewritten (null: never). */
	compaction: v.object({ target_rows: v.number(), deleted_share: v.nullable(v.number()) }),
	/** The role, key and indexed columns first, then the rest in schema order, within the viewer's bound. */
	fields: v.array(SchemaField),
	fields_cut: v.number(),
	primary_key: v.array(v.string()),
	indexes: v.array(SchemaIndex),
	indexes_cut: v.number(),
	roles: v.array(Played),
});
export type SchemaTable = v.InferOutput<typeof SchemaTable>;

const Connection = v.object({
	/** `columns` of `table` name a row of `references` by its `referenced_columns`, in order. */
	table: v.string(),
	columns: v.array(v.string()),
	references: v.string(),
	referenced_columns: v.array(v.string()),
	link: v.picklist(['document', 'item', 'graph']),
	suggested: v.boolean(),
});
export type SchemaConnection = v.InferOutput<typeof Connection>;

const DatasetSchema = v.object({
	id: v.string(),
	source: v.string(),
	kind: v.picklist(SOURCE_KINDS),
	description: v.object({
		declared_by: v.nullable(v.picklist(['file', 'stamp', 'person'])),
		/** The principal of the person whose description applies, and when they set it. */
		set_by: v.nullable(v.string()),
		set_at: v.nullable(v.string()),
		/** How a person's description stands to the pipeline's stamp it overrides: the roles the two give differently, by
		 *  the paths the description's form answers them by, and whether the pipeline has stamped another since. */
		overrides: v.nullable(v.object({ differs: v.array(v.string()), changed: v.boolean() })),
		/** The pipeline stamped a description on the tables, whichever applies. */
		stamped: v.boolean(),
		/** The descriptions people set could not be read just now, so one may stand that is not applied. */
		unchecked: v.boolean(),
		/** Why a description the dataset carries, or one a person set, could not be used. */
		problem: v.nullable(v.string()),
		/** The roles left out of the description that applies, each with why, as the facts say them. */
		left_out: v.optional(v.record(v.string(), v.string()), {}),
		/** What is wrong with the tables in each, said beside the role itself. */
		faults: v.optional(FaultsSchema, {}),
		/** No description applies: the roles and connections are the workbench's suggestion. */
		suggested: v.boolean(),
	}),
	/** Those with a role or a connection first, the rest by name. */
	tables: v.array(SchemaTable),
	connections: v.array(Connection),
	/** Tables with neither a role nor a connection. */
	unrelated: v.array(v.string()),
	unreadable: v.record(v.string(), v.string()),
	/** Tables past the viewer's bound, named alone. */
	tables_cut: v.array(v.string()),
});
export type DatasetSchema = v.InferOutput<typeof DatasetSchema>;

const schemaAt = query(v.object({ id: v.string(), at: v.array(v.string()) }), async ({ id, at }) =>
	orFail(
		await readJSON(
			serviceUrl(
				'viewer',
				withVersions(`${datasetPath(id)}/schema${descriptorRevisionQuery(id)}`, at),
			),
			DatasetSchema,
			'the viewer',
		),
	),
);
forgetOtherVersions(schemaAt, ({ id, at }) => ({ dataset: id, at: at.join(',') }));

/** A dataset's tables and how they connect, read from their metadata alone (`GET /api/datasets/{id}/schema`): each
 *  table's version, rows, fragments and deleted rows, fields, key and indexes with the rows each covers, and the roles
 *  and connections of the description that applies (or the suggestion's, marked so). Held per (dataset, versions): its
 *  tables at `at`, the versions its page reads it at (`./reading.ts`), as the descriptor is (`./explore.api.ts`). */
export function datasetSchema(id: string, at: readonly string[] = reading.versions(id)) {
	return schemaAt({ id, at: [...at] });
}

/** What a check found of one table's key, or of one reference (`viewer.services.integrity.Finding`). */
const Finding = v.object({
	kind: v.picklist(['key', 'reference']),
	table: v.string(),
	columns: v.array(v.string()),
	references: v.nullable(v.string()),
	referenced_columns: v.array(v.string()),
	rows: v.number(),
	read: v.number(),
	/** The rows read were blocks spread evenly over the table. */
	sampled: v.boolean(),
	/** Why the read ended before its rows did. */
	stopped: v.nullable(v.string()),
	/** How many of the rows read hold no value, by column. */
	nulls: v.record(v.string(), v.number()),
	/** How many keys several rows hold, or values name no row, and how many of the rows read hold them; null where that
	 *  was not established, for the reason `unchecked` gives. */
	keys: v.nullable(v.number()),
	bad_rows: v.nullable(v.number()),
	unchecked: v.nullable(v.string()),
	/** The keys or values the most rows hold, each as the rows' filters take it. */
	examples: v.array(v.object({ values: v.record(v.string(), v.string()), rows: v.number() })),
});
export type Finding = v.InferOutput<typeof Finding>;
const IntegrityReport = v.object({
	made_at: v.string(),
	tables: v.record(v.string(), v.object({ version: v.number(), committed_at: v.string() })),
	suggested: v.boolean(),
	findings: v.array(Finding),
});
export type IntegrityReport = v.InferOutput<typeof IntegrityReport>;

/** Check a dataset's keys and references at the versions its page reads, until `signal` gives it up. Asked for by a
 *  person alone, so no read of this layer: nothing asks it again. */
export const checkDataset = async (
	id: string,
	signal: AbortSignal,
): Promise<ApiResult<IntegrityReport>> =>
	readJSON(
		serviceUrl(
			'viewer',
			withVersions(`${datasetPath(id)}/check${descriptorRevisionQuery(id)}`, reading.versions(id)),
		),
		IntegrityReport,
		'the viewer',
		{ signal, timeoutMs: FILTERED_TIMEOUT_MS },
	);
