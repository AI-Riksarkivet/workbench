// A dataset's schema as the viewer answers it (`GET /api/datasets/{id}/schema`, `viewer.services.schema`), built from
// what the mock already declares of the dataset: its tables as its facts name them, and the description that applies
// (a stamp, the films' person record) or, where none does, the suggestion the mock answers (the films') or the one rule
// the real suggestion fills a plain table's items by (its one table with a full-text index). Each role keeps only the
// columns its table holds, and each connection only tables and columns that exist, as the viewer's does.
//
// A mock table's facts may carry `fragments`, `deleted_rows` and each index's `indexed_rows` and `unindexed_rows`, as
// the viewer's facts do (`workbench.lancekit.introspect.TableInfo`); one that names none is one fragment with no row
// deleted, every index covering every row.

type Json = Record<string, unknown>;

interface FactsColumn {
	name: string;
	arrow_type: string;
	nullable: boolean;
	vector_dim?: number | null;
	is_blob?: boolean;
	text?: boolean;
}

interface FactsIndex {
	name: string;
	index_type: string;
	columns: readonly string[];
	language?: string | null;
	metric?: string | null;
	indexed_rows?: number;
	unindexed_rows?: number;
}

/** A table as a mock's facts name it. */
export interface FactsTable {
	name: string;
	row_count: number;
	version: number;
	committed_at: string;
	columns: readonly FactsColumn[];
	indexes: readonly FactsIndex[];
	primary_key?: readonly string[];
	fragments?: number;
	deleted_rows?: number;
}

/** The roles a description declares, as far as the mocks' declare them: a type, so a descriptor a mock keeps as JSON
 *  (the films' record) is read as one. */
type Declared = {
	identity: { doc_key?: string; key_fields: readonly string[] };
	document?: {
		table: string;
		media_blob: string;
		mime?: string | null;
		thumbnail?: string | null;
		thumbnail_mime?: string | null;
		time_base?: { num: string; den: string } | null;
	} | null;
	display?: {
		title?: readonly string[];
		body?: string | null;
		caption?: string | null;
		metadata?: readonly { field: string; label: string }[];
	};
	time?: { start: string; end: string } | null;
	atlas?: readonly {
		name: string;
		table: string;
		x: string;
		y: string;
		cluster: string | null;
	}[];
	search?: { row_table: string; fts?: { table: string; column: string } | null };
	searches?: readonly {
		name?: string;
		row_table: string;
		fts?: { table: string; column: string } | null;
		filterable?: readonly string[];
	}[];
	capabilities?: Record<string, string>;
	graph?: Graph | null;
};

/** A choice of the suggestion door's answer (`workbench.lancekit.suggestion.Choice`). */
interface Choice {
	state: string;
	value: unknown;
}

interface Played {
	role: string;
	name: string | null;
	columns: Record<string, string[]>;
	suggested: boolean;
}

/** The graph a description states (`workbench.lancekit.descriptor.GraphBinding`). */
type Column = string | null | undefined;
interface Graph {
	nodes: {
		label: string;
		table: string;
		key: string;
		name?: Column;
		type?: Column;
		passage?: {
			document: string;
			text: string;
			title?: Column;
			start?: Column;
			end?: Column;
		} | null;
	}[];
	relationships: {
		type: string;
		table: string;
		source: string;
		target: string;
		source_key: string;
		target_key: string;
		kind?: Column;
	}[];
}

interface Connection {
	table: string;
	columns: string[];
	references: string;
	referenced_columns: string[];
	link: 'document' | 'item' | 'graph';
	suggested: boolean;
}

/** What the answer is built from. */
export interface SchemaOf {
	id: string;
	source: string;
	kind: string;
	tables: Record<string, FactsTable>;
	declared: Declared | null;
	declaredBy: 'file' | 'stamp' | 'person' | null;
	setBy?: string | null;
	setAt?: string | null;
	/** The pipeline stamped it, and how a person's description stands to that stamp (ADR 0048). */
	stamped?: boolean;
	overrides?: { differs: string[]; changed: boolean } | null;
	/** The suggestion the mock answers where no description applies (`suggestionOf`); none suggests from the tables. */
	suggestion?: Json | null;
	unreadable?: Record<string, string>;
	problem?: string | null;
}

class Layout {
	readonly roles = new Map<string, Played[]>();
	readonly connections: Connection[] = [];
	constructor(
		readonly tables: Record<string, FactsTable>,
		readonly suggested: boolean,
	) {}

	holds(
		table: string | null | undefined,
		columns: readonly (string | null | undefined)[],
	): boolean {
		const info = table ? this.tables[table] : undefined;
		return (
			info !== undefined &&
			columns.every((c) => c !== null && c !== undefined && info.columns.some((f) => f.name === c))
		);
	}

	play(
		table: string | null | undefined,
		role: string,
		columns: Record<string, readonly (string | null | undefined)[]>,
		name: string | null = null,
	): void {
		const info = table ? this.tables[table] : undefined;
		if (!table || info === undefined) return;
		const held: Record<string, string[]> = {};
		for (const [what, named] of Object.entries(columns)) {
			const kept = named.filter(
				(c): c is string => typeof c === 'string' && info.columns.some((f) => f.name === c),
			);
			if (kept.length > 0) held[what] = kept;
		}
		const played = { role, name, columns: held, suggested: this.suggested };
		const roles = this.roles.get(table) ?? [];
		if (!roles.some((r) => JSON.stringify(r) === JSON.stringify(played))) roles.push(played);
		this.roles.set(table, roles);
	}

	link(
		table: string | null | undefined,
		columns: readonly string[],
		references: string | null | undefined,
		referenced: readonly string[],
		link: Connection['link'],
	): void {
		if (!table || !references || table === references || columns.length === 0) return;
		if (!this.holds(table, columns) || !this.holds(references, referenced)) return;
		const found = {
			table,
			columns: [...columns],
			references,
			referenced_columns: [...referenced],
			link,
			suggested: this.suggested,
		};
		// One a pair, whatever roles say it.
		const pair = (c: Connection): string =>
			JSON.stringify([c.table, c.columns, c.references, c.referenced_columns]);
		if (!this.connections.some((c) => pair(c) === pair(found))) this.connections.push(found);
	}

	keyed(
		table: string | null | undefined,
		role: string,
		columns: Record<string, readonly (string | null | undefined)[]>,
		key: readonly string[],
		items: string | null | undefined,
		name: string | null = null,
	): void {
		this.play(table, role, { ...columns, key }, name);
		this.link(table, key, items, key, 'item');
	}

	graph({ nodes, relationships }: Graph, documents: string | null, docKey: string | null): void {
		for (const { table, label, key, name, type, passage } of nodes) {
			if (!passage) {
				this.play(table, 'entities', { key: [key], name: [name], type: [type] }, label);
				continue;
			}
			const { document, text, title, start, end } = passage;
			const columns = { key: [key], document_key: [document], text: [text], title: [title] };
			this.play(table, 'passages', { ...columns, start: [start], end: [end] }, label);
			if (docKey) this.link(table, [document], documents, [docKey], 'document');
		}
		for (const r of relationships) {
			const [from, to] = [r.source, r.target].map((l) => nodes.find((n) => n.label === l));
			const located = Boolean(from?.passage) !== Boolean(to?.passage);
			const ends = { source: [r.source_key], target: [r.target_key], type: [r.kind] };
			this.play(r.table, located ? 'mentions' : 'relationships', ends, r.type);
			if (from) this.link(r.table, [r.source_key], from.table, [from.key], 'graph');
			if (to) this.link(r.table, [r.target_key], to.table, [to.key], 'graph');
		}
	}
}

const split = (target: string): [string, string | null] => {
	const [table = '', column] = target.split('.', 2);
	return [table, column ?? null];
};

function declaredLayout(declared: Declared, layout: Layout): void {
	const key = declared.identity.key_fields;
	const docKey = declared.identity.doc_key ?? 'doc_id';
	const display = declared.display ?? {};
	const document = declared.document ?? null;
	const documents = document?.table ?? null;
	const titles = display.title ?? [];
	const details = (display.metadata ?? []).map((m) => m.field);
	if (document) {
		layout.play(documents, 'documents', {
			key: [docKey],
			media: [document.media_blob],
			mime: [document.mime],
			thumbnail: [document.thumbnail],
			thumbnail_mime: [document.thumbnail_mime],
			time_base: document.time_base ? [document.time_base.num, document.time_base.den] : [],
			title: titles,
			detail: details,
		});
	}
	const searches = declared.searches ?? (declared.search ? [declared.search] : []);
	for (const search of searches) {
		const rows = search.row_table;
		layout.play(
			rows,
			'items',
			{
				key,
				document_key: document ? [docKey] : [],
				full_text: search.fts && search.fts.table === rows ? [search.fts.column] : [],
				filter: 'filterable' in search ? (search.filterable ?? []) : [],
				title: titles,
				body: [display.body],
				caption: [display.caption],
				detail: details,
				time: declared.time ? [declared.time.start, declared.time.end] : [],
			},
			'name' in search ? (search.name ?? 'default') : 'default',
		);
		layout.link(rows, [docKey], documents, [docKey], 'document');
	}
	const items = searches[0]?.row_table ?? null;
	for (const space of declared.atlas ?? []) {
		const columns = { x: [space.x], y: [space.y], cluster: [space.cluster] };
		layout.keyed(space.table, 'atlas', columns, key, items, space.name);
	}
	const capabilities = declared.capabilities ?? {};
	if (capabilities.frames) {
		const [table, column] = split(capabilities.frames);
		layout.keyed(table, 'frames', { frame: [column], frame_index: ['frame_idx'] }, key, items);
	}
	if (capabilities.topics) {
		const [table, column] = split(capabilities.topics);
		layout.play(table, 'topics', { hierarchy: [column], layers: ['layers'], count: ['n_chunks'] });
	}
	if (declared.graph) layout.graph(declared.graph, documents, document ? docKey : null);
}

/** A choice's value where one candidate fits it or a table states it. */
const one = (choice: unknown): unknown => {
	const c = choice as Choice | undefined;
	return c && (c.state === 'suggested' || c.state === 'stated') ? c.value : null;
};

function suggestedLayout(suggestion: Json, layout: Layout): void {
	const document = one(suggestion.document) as Json | null;
	const search = one(suggestion.search) as Json | null;
	const docKey = search ? (one(search.doc_key) as string | null) : null;
	const key = search ? ((one(search.key_fields) as string[] | null) ?? []) : [];
	const documents = document ? (document.table as string) : null;
	if (document) {
		const rate = one(document.time_base) as { num: string; den: string } | null;
		layout.play(documents, 'documents', {
			key: [docKey],
			media: [document.media_blob as string],
			mime: [one(document.mime) as string | null],
			thumbnail: [one(document.thumbnail) as string | null],
			thumbnail_mime: [one(document.thumbnail_mime) as string | null],
			time_base: rate ? [rate.num, rate.den] : [],
		});
	}
	const items = search ? (search.row_table as string) : null;
	if (search) {
		const fts = one(search.fts) as { column: string } | null;
		layout.play(items, 'items', {
			key,
			document_key: document ? [docKey] : [],
			full_text: fts ? [fts.column] : [],
		});
		if (docKey) layout.link(items, [docKey], documents, [docKey], 'document');
		const [x, y, cluster] = ['atlas_x', 'atlas_y', 'atlas_cluster'].map(
			(role) => one(search[role]) as string | null,
		);
		if (x && y) layout.keyed(items, 'atlas', { x: [x], y: [y], cluster: [cluster] }, key, items);
	}
	for (const space of (suggestion.atlas ?? []) as {
		name: string;
		table: string;
		x: string;
		y: string;
		cluster: string | null;
	}[]) {
		const columns = { x: [space.x], y: [space.y], cluster: [space.cluster] };
		layout.keyed(space.table, 'atlas', columns, key, items, space.name);
	}
	const frames = one(suggestion.frames) as { table: string; picture: string } | null;
	if (frames) {
		const { table, picture } = frames;
		layout.keyed(table, 'frames', { frame: [picture], frame_index: ['frame_idx'] }, key, items);
	}
	const embeddings = one(suggestion.embeddings) as string | null;
	if (embeddings) {
		const [table, column] = split(embeddings);
		layout.keyed(table, 'embeddings', { vector: [column] }, key, items);
	}
	const graph = one(suggestion.graph) as Graph | null;
	if (graph) layout.graph(graph, documents, docKey);
}

/** The one rule the real suggestion fills a plain dataset's items by, where the mock answers no suggestion of it: the
 *  one table a full-text index makes searchable, its full-text column stated by Lance (`suggestion._row_tables`). */
function tablesSuggestion(tables: Record<string, FactsTable>): Json {
	const searchable = Object.values(tables).filter((t) =>
		t.indexes.some((i) => i.index_type === 'Inverted'),
	);
	const only = searchable.length === 1 ? searchable[0] : undefined;
	const fts = only?.indexes.find((i) => i.index_type === 'Inverted' && i.columns.length === 1);
	return {
		document: { state: 'absent', value: null },
		search: only
			? {
					state: 'suggested',
					value: {
						row_table: only.name,
						fts: { state: 'stated', value: fts ? { column: fts.columns[0] } : null },
						key_fields: { state: 'asked', value: null },
						doc_key: { state: 'absent', value: null },
					},
				}
			: { state: 'asked', value: null },
		atlas: [],
	};
}

const isText = (arrowType: string): boolean =>
	['string', 'large_string', 'string_view'].includes(arrowType);

function answered(info: FactsTable, roles: Played[]): Json {
	const live = info.row_count;
	return {
		name: info.name,
		version: info.version,
		committed_at: info.committed_at,
		row_count: info.row_count,
		fragments: info.fragments ?? 1,
		deleted_rows: info.deleted_rows ?? 0,
		compaction: { target_rows: 1_048_576, deleted_share: 0.1 },
		fields: info.columns.map((c) => ({
			name: c.name,
			arrow_type: c.arrow_type,
			nullable: c.nullable,
			// Facts that name neither are read from the type, as the viewer reads both.
			vector_dim:
				c.vector_dim ??
				(Number(/^fixed_size_list<[^>]*>\[(\d+)\]$/.exec(c.arrow_type)?.[1] ?? 0) || null),
			is_blob: c.is_blob ?? c.arrow_type.startsWith('extension<lance.blob.v2'),
			text: c.text ?? isText(c.arrow_type),
		})),
		fields_cut: 0,
		primary_key: info.primary_key ?? [],
		indexes: info.indexes.map((i) => ({
			name: i.name,
			index_type: i.index_type,
			method: i.index_type === 'Vector' ? 'IVF_PQ' : null,
			columns: [...i.columns],
			language: i.language ?? null,
			metric: i.metric ?? null,
			indexed_rows: i.indexed_rows ?? live,
			unindexed_rows: i.unindexed_rows ?? 0,
		})),
		indexes_cut: 0,
		roles,
	};
}

/** The schema door's answer for a dataset the mock declares. */
export function schemaAnswer(of: SchemaOf): Json {
	const layout = new Layout(of.tables, of.declared === null);
	if (of.declared !== null) declaredLayout(of.declared, layout);
	else suggestedLayout(of.suggestion ?? tablesSuggestion(of.tables), layout);
	const related = new Set([
		...layout.roles.keys(),
		...layout.connections.flatMap((c) => [c.table, c.references]),
	]);
	const names = Object.keys(of.tables).sort();
	const ordered = [...names.filter((n) => related.has(n)), ...names.filter((n) => !related.has(n))];
	return {
		id: of.id,
		source: of.source,
		kind: of.kind,
		description: {
			declared_by: of.declaredBy,
			set_by: of.setBy ?? null,
			set_at: of.setAt ?? null,
			overrides: of.overrides ?? null,
			stamped: of.stamped ?? false,
			unchecked: false,
			problem: of.problem ?? null,
			suggested: of.declared === null,
		},
		tables: ordered.map((n) => answered(of.tables[n] as FactsTable, layout.roles.get(n) ?? [])),
		connections: layout.connections,
		unrelated: names.filter((n) => !related.has(n)),
		unreadable: of.unreadable ?? {},
		tables_cut: [],
	};
}

/** The check door's answer (`GET /api/datasets/{id}/check`, `viewer.services.integrity`) at the versions a page names: the
 *  letters with a fault of each kind and a reference read in part, a plain table with a key of its own, anything else with
 *  nothing to check. */
export function integrityOf(
	id: string,
	tables: Record<string, { version: number; committed_at: string }>,
): Json {
	const of = (more: Json): Json => ({
		references: null,
		referenced_columns: [],
		sampled: false,
		stopped: null,
		nulls: {},
		keys: 0,
		bad_rows: 0,
		unchecked: null,
		examples: [],
		...more,
	});
	const findings: Record<string, Json[]> = {
		'lake~acme$letters': [
			of({
				kind: 'key',
				table: 'documents',
				columns: ['doc_id'],
				rows: 3,
				read: 3,
				nulls: { doc_id: 1 },
				keys: 1,
				bad_rows: 2,
				examples: [{ values: { doc_id: 'letter-002' }, rows: 2 }],
			}),
			of({
				kind: 'key',
				table: 'chunks',
				columns: ['doc_id', 'chunk_id'],
				rows: 4,
				read: 4,
				nulls: { doc_id: 0, chunk_id: 0 },
			}),
			of({
				kind: 'reference',
				table: 'chunks',
				columns: ['doc_id'],
				references: 'documents',
				referenced_columns: ['doc_id'],
				rows: 40_000_000,
				read: 13_369_344,
				sampled: true,
				nulls: { doc_id: 0 },
				keys: 1,
				bad_rows: 6,
				examples: [{ values: { doc_id: 'letter-009' }, rows: 6 }],
			}),
		],
		'archive~field$survey': [
			of({
				kind: 'key',
				table: 'observations',
				columns: ['n'],
				rows: 5,
				read: 5,
				nulls: { n: 2 },
			}),
		],
	};
	return {
		made_at: '2026-12-22T09:30:00Z',
		tables,
		suggested: false,
		findings: findings[id] ?? [],
	};
}
