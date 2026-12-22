/**
 * The schema as the description being filled in would have it: each table with the roles the answers so far give it, and
 * the references between them, in the shape the viewer answers for a description that is saved (`DatasetSchema`). So the
 * Schema panel draws an unsaved description with the cards, the wires and the list it draws a saved one with. A role
 * the suggestion filled in and the person has not answered is a suggestion still, drawn as one.
 *
 * Only what the panel draws: the save is built, judged and answered by the annotator, and the panel then reads the
 * viewer's own.
 */
import type { DatasetSchema, SchemaConnection, SchemaTable } from '#lib/api/datasets.api.ts';
import type { DescribeForm, Place } from './form.ts';

type Played = SchemaTable['roles'][number];

/** The part a role's columns play in its table's own role, as the viewer names it (`viewer.services.schema`). */
const DOCUMENT_PARTS: Readonly<Record<string, string>> = {
	document: 'media',
	'document.mime': 'mime',
	'document.thumbnail': 'thumbnail',
	'document.thumbnail_mime': 'thumbnail_mime',
	'document.time_base': 'time_base',
	'document.title': 'title',
	'document.metadata': 'detail',
};
const ITEM_PARTS: Readonly<Record<string, string>> = {
	'search.key_fields': 'key',
	'search.doc_key': 'document_key',
	'search.fts': 'full_text',
	'search.filterable': 'filter',
	'search.time': 'time',
	'search.body': 'body',
	'search.title': 'title',
	'search.caption': 'caption',
	'search.metadata': 'detail',
	'search.alignments': 'alignments',
};
/** The roles that name one column of a table of their own, or the table alone. */
const OWN_PARTS: readonly (readonly [string, Played['role'], string | null])[] = [
	['frames', 'frames', 'frame'],
	['diarization', 'turns', null],
	['topics', 'topics', 'hierarchy'],
	['scores', 'scores', 'score'],
	['embeddings', 'embeddings', 'vector'],
];
/** A knowledge graph's tables, by what follows the prefix its entities table names them with, and their columns
 *  (`workbench.lancekit.capability_tables`). */
const GRAPH_TABLES: readonly (readonly [string, Played['role'], Record<string, string[]>])[] = [
	['entities', 'entities', { key: ['entity_id'], name: ['name'], type: ['entity_type'] }],
	['chunks', 'clips', { key: ['chunk_id'], document_key: ['doc_id'], text: ['text'] }],
	['mentions', 'mentions', { entity: ['source_entity_id'], clip: ['target_chunk_id'] }],
	[
		'relationships',
		'relationships',
		{ source: ['source_entity_id'], target: ['target_entity_id'] },
	],
];

/** `schema`'s tables and references as `form`'s answers give them. */
export function drafted(schema: DatasetSchema, form: DescribeForm): DatasetSchema {
	const fields = new Map(form.fields.map((field) => [field.path, field]));
	const places = (path: string): Place[] => fields.get(path)?.places ?? [];
	const holds = (table: string | undefined, column: string): boolean =>
		schema.tables
			.find((t) => t.name === table)
			?.fields.some((held: { name: string }) => held.name === column) ?? false;
	const pending = (path: string): boolean => fields.get(path)?.pending ?? false;

	const roles = new Map<string, Played[]>();
	const play = (
		table: string,
		role: Played['role'],
		columns: Record<string, string[]>,
		suggested: boolean,
		name: string | null = null,
	): void => {
		const held = Object.entries(columns)
			.map(([part, named]) => [part, named.filter((column) => holds(table, column))] as const)
			.filter(([, named]) => named.length > 0);
		roles.set(table, [
			...(roles.get(table) ?? []),
			{ role, name, columns: Object.fromEntries(held), suggested },
		]);
	};
	const parts = (named: Readonly<Record<string, string>>): Record<string, string[]> => {
		const out: Record<string, string[]> = {};
		for (const [path, part] of Object.entries(named)) {
			const columns = places(path).flatMap((p) => (p.column === null ? [] : [p.column]));
			if (columns.length > 0) out[part] = columns;
		}
		return out;
	};

	const documents = places('document')[0]?.table;
	const items = places('search')[0]?.table;
	const docKey = places('search.doc_key')[0]?.column ?? null;
	if (documents !== undefined)
		play(
			documents,
			'documents',
			{ ...(docKey === null ? {} : { key: [docKey] }), ...parts(DOCUMENT_PARTS) },
			pending('document'),
		);
	if (items !== undefined) play(items, 'items', parts(ITEM_PARTS), pending('search'));
	for (const field of form.fields.filter((f) => f.path.startsWith('atlas.'))) {
		const [x, y, cluster] = field.places;
		if (x?.column && y?.column && cluster?.column)
			play(
				x.table,
				'atlas',
				{ x: [x.column], y: [y.column], cluster: [cluster.column] },
				false,
				field.path.slice('atlas.'.length),
			);
	}
	for (const [path, role, part] of OWN_PARTS)
		for (const { table, column } of places(path))
			play(
				table,
				role,
				part !== null && column !== null ? { [part]: [column] } : {},
				pending(path),
			);
	const entities = places('graph')[0]?.table;
	const prefix = entities?.replace(/entities$/, '');
	const inGraph = new Set<string>();
	if (prefix !== undefined)
		for (const [suffix, role, columns] of GRAPH_TABLES) {
			inGraph.add(`${prefix}${suffix}`);
			play(`${prefix}${suffix}`, role, columns, pending('graph'));
		}

	const connections: SchemaConnection[] = schema.connections.filter(
		(c) => c.link === 'graph' && inGraph.has(c.table),
	);
	/** A table's column naming a document, by the key the documents hold. */
	const naming = (table: string, column: string, suggested: boolean): void => {
		if (documents === undefined || docKey === null || table === documents) return;
		if (!holds(table, column) || !holds(documents, docKey)) return;
		connections.unshift({
			table,
			columns: [column],
			references: documents,
			referenced_columns: [docKey],
			link: 'document',
			suggested,
		});
	};
	if (prefix !== undefined) naming(`${prefix}chunks`, 'doc_id', pending('graph'));
	for (const { table } of places('diarization')) naming(table, 'doc_id', pending('diarization'));
	if (items !== undefined && docKey !== null) naming(items, docKey, pending('search.doc_key'));

	return {
		...schema,
		connections,
		tables: schema.tables.map((table) => ({ ...table, roles: roles.get(table.name) ?? [] })),
	};
}
