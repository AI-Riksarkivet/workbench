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
	topic: 'Atlas topic',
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

/** The plain word for each of Arrow's own types that has one. */
const TYPE_WORDS: readonly (readonly [RegExp, string])[] = [
	[/^(large_)?string(_view)?$/, 'text'],
	[/^u?int\d+$/, 'whole number'],
	[/^(halffloat|float|double|decimal\d*)$/, 'number'],
	[/^bool$/, 'yes or no'],
	[/^date\d+$/, 'date'],
	[/^timestamp$/, 'date and time'],
	[/^time\d+$/, 'time'],
	[/^(large_|fixed_size_)?binary(_view)?$/, 'bytes'],
	[/^struct$/, 'record'],
];
const typeWord = (type: string): string => TYPE_WORDS.find(([is]) => is.test(type))?.[1] ?? type;

/** A field's type in a plain word, short; the whole Arrow type is its tooltip wherever this is said. */
export function typeText(
	field: Pick<SchemaField, 'is_blob' | 'vector_dim' | 'arrow_type'>,
): string {
	if (field.is_blob) return 'file';
	if (field.vector_dim !== null) return `vector ${field.vector_dim}`;
	const type = field.arrow_type;
	const list = /^(?:large_|fixed_size_)?list<(?:\w+: )?(\w+)/.exec(type);
	const held = list && typeWord(list[1]!);
	if (held)
		return held === 'text' ? 'list of text' : /number/.test(held) ? 'list of numbers' : 'list';
	const values = /^dictionary<values=(\w+)/.exec(type);
	if (values) return typeWord(values[1]!);
	const extension = /^extension<(?:arrow\.)?([\w.]+)/.exec(type);
	if (extension) return extension[1]!;
	return typeWord(/^\w+/.exec(type)?.[0] ?? type);
}

/** The type in words of a column as the viewer lists a table's or a filter's: its kind says a file, `dim` how long a vector
 *  is, where that is known. */
export const columnType = (column: {
	kind: string;
	arrow_type: string;
	dim?: number | null;
}): string =>
	typeText({
		arrow_type: column.arrow_type,
		is_blob: column.kind === 'blob',
		vector_dim: column.dim ?? null,
	});

const INDEX_WORDS: Readonly<Record<string, string>> = {
	Inverted: 'Full text',
	Vector: 'Vector',
	BTree: 'Sorted',
	Bitmap: 'Bitmap',
	LabelList: 'Labels',
	NGram: 'N-gram',
	ZoneMap: 'Zone map',
	BloomFilter: 'Bloom filter',
	FM: 'Substring',
	RTree: 'Spatial',
	Json: 'JSON',
	MinHashLsh: 'Near duplicates',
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

/** What is worth saying of how a table is stored: its fragments and deleted rows in a few words, whether compaction
 *  would reclaim the deleted ones (`marked`), and the whole of it; null for one fragment with nothing deleted. Judged by
 *  the table's own settings (`lance_docs/lance/guide/compaction.md` § Per-fragment candidacy): one past the share as a
 *  whole holds at least one fragment past it. */
export function storage(
	table: Pick<SchemaTable, 'row_count' | 'deleted_rows' | 'fragments' | 'compaction'>,
): { text: string; detail: string; marked: boolean } | null {
	const { row_count, deleted_rows, fragments, compaction } = table;
	if (fragments <= 1 && deleted_rows === 0) return null;
	const written = row_count + deleted_rows;
	const share = compaction.deleted_share;
	const marked = share !== null && deleted_rows / written > share;
	// Fragments that hold the target's rows already are left as they are.
	const fit = Math.max(1, Math.ceil(row_count / Math.max(1, compaction.target_rows)));
	const detail: string[] = [];
	if (fragments > fit)
		detail.push(
			`Its rows are in ${counted(fragments, 'fragment')} and would fit in ${fit.toLocaleString()}: compaction merges them, so a read opens fewer files.`,
		);
	else if (fragments > 1) detail.push(`Its rows are in ${counted(fragments, 'fragment')}.`);
	if (deleted_rows > 0)
		detail.push(
			`${counted(deleted_rows, 'row')} of the ${written.toLocaleString()} it stores ${deleted_rows === 1 ? 'is' : 'are'} deleted (${Math.round((100 * deleted_rows) / written)}%)${marked ? `: past ${Math.round(100 * Math.max(0, share))}%, compaction rewrites the files without them.` : '.'}`,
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

/** Who described the dataset, in the footer's words; a person is named after them. */
export const DESCRIBED_BY: Readonly<
	Record<NonNullable<DatasetSchema['description']['declared_by']>, string>
> = {
	file: 'Described by the deployment',
	stamp: 'Described by its pipeline',
	person: 'Described by',
};
