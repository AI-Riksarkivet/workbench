/**
 * The Schema panel in words: a table's roles, a field's type and what it is for, an index's kind and what it leaves
 * uncovered, and a table's fragments and deleted rows. Pure, so the diagram and the list say each the same way.
 */
import type {
	DatasetSchema,
	SchemaConnection,
	SchemaField,
	SchemaIndex,
	SchemaTable,
} from '#lib/api/datasets.api.ts';
import { counted } from '#lib/dock/panel-footer.ts';

type Role = SchemaTable['roles'][number]['role'];

const ROLE_WORDS: Readonly<Record<Role, string>> = {
	documents: 'Documents',
	items: 'Items',
	vectors: 'Vectors',
	atlas: 'Atlas points',
	frames: 'Frames',
	turns: 'Speaker turns',
	topics: 'Topic tree',
	entities: 'Entities',
	relationships: 'Relationships',
	mentions: 'Mentions',
	passages: 'Passages',
	scores: 'Scores',
	embeddings: 'Embeddings',
};

/** The roles a table plays in a graph, which holds several of each: they are told apart by what the graph calls them. */
const IN_GRAPH: ReadonlySet<Role> = new Set(['entities', 'relationships', 'mentions', 'passages']);

/** A table's roles, each once, the first the one it is known by: a graph's by its name too ("Entities: Person"), where
 *  that says more than the role does (a graph may call its entities `Entity`). */
export const rolesOf = (table: SchemaTable): string[] => [
	...new Set(
		table.roles.map(({ role, name }) => {
			const word = ROLE_WORDS[role];
			const alike = name?.toLowerCase().slice(0, 5) === word.toLowerCase().slice(0, 5);
			return IN_GRAPH.has(role) && name !== null && !alike ? `${word}: ${name}` : word;
		}),
	),
];

/** What a field is for in a role, by the word the viewer names its part with. */
const USE_WORDS: Readonly<Record<string, string>> = {
	key: 'Key',
	document_key: 'Names its document',
	media: 'Media',
	mime: 'Media type',
	thumbnail: 'Thumbnail',
	thumbnail_mime: 'Thumbnail type',
	time_base: 'Time base',
	title: 'Title',
	detail: 'Detail',
	full_text: 'Searched text',
	vector: 'Searched vector',
	filter: 'Filter',
	body: 'Body text',
	caption: 'Caption',
	time: 'Time',
	alignments: 'Word timings',
	x: 'Atlas x',
	y: 'Atlas y',
	cluster: 'Atlas cluster',
	channel: 'Atlas colour',
	frame: 'Frame picture',
	frame_index: 'Frame number',
	speaker: 'Speaker',
	start: 'Start',
	end: 'End',
	hierarchy: 'Topic tree',
	layers: 'Tree layers',
	count: 'Chunk count',
	name: 'Name',
	type: 'Type',
	text: 'Text',
	source: 'Relates from',
	target: 'Relates to',
	score: 'Score',
};

/** What the description (or the suggestion) uses `field` of `table` for, each once. */
export function usesOf(table: SchemaTable, field: string): string[] {
	const used = table.roles.flatMap((played) =>
		Object.entries(played.columns)
			.filter(([, columns]) => columns.includes(field))
			.map(([part]) =>
				// The vectors rows are compared by for sampling offer no search of their own.
				part === 'vector' && played.role === 'embeddings'
					? 'Compared vector'
					: (USE_WORDS[part] ?? part),
			),
	);
	return [...new Set(used)];
}

/** Whether `field` is a part of its table's key: the one Lance states, or the one the description names. */
export const isKey = (table: SchemaTable, field: string): boolean =>
	table.primary_key.includes(field) ||
	table.roles.some((played) => played.columns['key']?.includes(field) ?? false);

/** The connections `field` of `table` references another table by, each with the column it names there. */
export function referencesOf(
	schema: Pick<DatasetSchema, 'connections'>,
	table: string,
	field: string,
): { connection: SchemaConnection; column: string }[] {
	return schema.connections.flatMap((connection) => {
		const at = connection.table === table ? connection.columns.indexOf(field) : -1;
		return at < 0 ? [] : [{ connection, column: connection.referenced_columns[at] ?? '' }];
	});
}

/** A field's type as a card says it, short; the whole Arrow type is its tooltip and the list's. */
export function typeText(field: SchemaField): string {
	if (field.is_blob) return 'blob';
	if (field.vector_dim !== null) return `vector ${field.vector_dim}`;
	const type = field.arrow_type;
	const list = /^(?:large_)?list<(?:\w+: )?(\w+)/.exec(type);
	if (list) return `list<${list[1]}>`;
	const values = /^dictionary<values=(\w+)/.exec(type);
	if (values) return values[1]!;
	const extension = /^extension<(?:arrow\.)?(\w+)>/.exec(type);
	if (extension) return extension[1]!;
	return /^\w+/.exec(type)?.[0] ?? type;
}

const INDEX_WORDS: Readonly<Record<string, string>> = {
	Inverted: 'Full text',
	Vector: 'Vector',
	BTree: 'Sorted',
	Bitmap: 'Bitmap',
	LabelList: 'Labels',
	NGram: 'N-gram',
	ZoneMap: 'Zone map',
	BloomFilter: 'Bloom filter',
	FMIndex: 'Substring',
	RTree: 'Spatial',
};

/** An index's kind in words: "Full text", "Vector"; a kind with no word here is named as Lance names it. */
export const indexKind = (index: SchemaIndex): string =>
	INDEX_WORDS[index.index_type] ?? index.index_type;

/** What an index leaves uncovered, or null when it covers every row. Rows appended since it was built stay found, by
 *  reading them unindexed, which slows a search as they grow (`lance_docs/lance/guide/indexing.md` § Maintain Indexes
 *  after Appends). */
export function coverage(index: SchemaIndex): string | null {
	const { indexed_rows, unindexed_rows } = index;
	if (unindexed_rows === 0) return null;
	const total = counted(indexed_rows + unindexed_rows, 'row');
	return `${unindexed_rows.toLocaleString()} of ${total} ${unindexed_rows === 1 ? 'is' : 'are'} not indexed: a search reads ${unindexed_rows === 1 ? 'it' : 'them'} unindexed`;
}

/** The share of deleted rows past which Lance's compaction rewrites a fragment (`materialize_deletions_threshold`), and
 *  the rows it fills one to (`target_rows_per_fragment`): `lance_docs/lance/guide/compaction.md` § Per-fragment
 *  candidacy. A table past the share as a whole holds at least one fragment past it. */
const DELETED_SHARE = 0.1;
const FRAGMENT_ROWS = 1_048_576;

/** What is worth saying of how a table is stored: its fragments and deleted rows in a few words, whether compaction
 *  would reclaim the deleted ones (`marked`), and the whole of it; null for one fragment with nothing deleted. */
export function storage(
	table: Pick<SchemaTable, 'row_count' | 'deleted_rows' | 'fragments'>,
): { text: string; detail: string; marked: boolean } | null {
	const { row_count, deleted_rows, fragments } = table;
	if (fragments <= 1 && deleted_rows === 0) return null;
	const written = row_count + deleted_rows;
	const marked = deleted_rows / written > DELETED_SHARE;
	const fit = Math.max(1, Math.ceil(row_count / FRAGMENT_ROWS));
	const detail: string[] = [];
	if (fragments > fit)
		detail.push(
			`Its rows are in ${counted(fragments, 'fragment')} and would fit in ${fit.toLocaleString()}: compaction merges them, so a read opens fewer files.`,
		);
	else if (fragments > 1) detail.push(`Its rows are in ${counted(fragments, 'fragment')}.`);
	if (deleted_rows > 0)
		detail.push(
			`${counted(deleted_rows, 'row')} of the ${written.toLocaleString()} it stores ${deleted_rows === 1 ? 'is' : 'are'} deleted (${Math.round((100 * deleted_rows) / written)}%)${marked ? ': past a tenth, compaction rewrites the files without them.' : '.'}`,
		);
	return {
		text: [
			fragments > 1 ? counted(fragments, 'fragment') : null,
			deleted_rows > 0 ? counted(deleted_rows, 'deleted row') : null,
		]
			.filter((part) => part !== null)
			.join(' · '),
		detail: detail.join(' '),
		marked,
	};
}

/** A connection as a sentence: "chunks.doc_id names documents.doc_id". */
export function connectionText(connection: SchemaConnection): string {
	const side = (table: string, columns: readonly string[]): string =>
		columns.length === 1 ? `${table}.${columns[0]}` : `${table} (${columns.join(', ')})`;
	return `${side(connection.table, connection.columns)} names ${side(connection.references, connection.referenced_columns)}${connection.suggested ? ', suggested' : ''}`;
}

/** The description the roles come from, in the footer's words; a person's is worded where their name is read. */
export function descriptionText(description: DatasetSchema['description']): string {
	switch (description.declared_by) {
		case 'file':
			return 'Described by the deployment';
		case 'stamp':
			return 'Described by its pipeline';
		case 'person':
			return 'Described by';
		case null:
			return description.problem
				? 'Suggested: its description could not be used'
				: 'Suggested: not described';
	}
}
