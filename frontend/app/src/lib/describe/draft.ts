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
const FRAME_PARTS: Readonly<Record<string, string>> = {
	frames: 'frame',
	'frames.thumbnail': 'thumbnail',
	'frames.thumbnail_mime': 'thumbnail_mime',
};
/** The roles that name one column of a table of their own, or the table alone. */
const OWN_PARTS: readonly (readonly [string, Played['role'], string | null])[] = [
	['diarization', 'turns', null],
	['topics', 'topics', 'hierarchy'],
	['scores', 'scores', 'score'],
	['embeddings', 'embeddings', 'vector'],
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
	const topics = places('search.atlas_topics').flatMap(({ column }) => column ?? []);
	/** The atlas drawn from the columns at `x` and `y`, its points grouped by the one at `cluster` where there is one; the
	 *  items' own are named by their topics. */
	const placed = (
		[x, y, cluster]: readonly (Place | undefined)[],
		suggested: boolean,
		name: string | null,
	): void => {
		if (!x?.column || !y?.column) return;
		const columns = {
			x: [x.column],
			y: [y.column],
			cluster: cluster?.column ? [cluster.column] : [],
			topic: x.table === items ? topics : [],
		};
		play(x.table, 'atlas', columns, suggested, name);
	};
	placed(
		['search.atlas_x', 'search.atlas_y', 'search.atlas_cluster'].map((path) => places(path)[0]),
		pending('search.atlas_x'),
		null,
	);
	for (const field of form.fields.filter((f) => f.path.startsWith('atlas.')))
		placed(field.places, false, field.path.slice('atlas.'.length));
	const frames = places('frames')[0]?.table;
	if (frames !== undefined) play(frames, 'frames', parts(FRAME_PARTS), pending('frames'));
	for (const [path, role, part] of OWN_PARTS)
		for (const { table, column } of places(path))
			play(
				table,
				role,
				part !== null && column !== null ? { [part]: [column] } : {},
				pending(path),
			);
	const connections: SchemaConnection[] = [];
	/** Add a connection, once however many roles say it. */
	const join = (connection: SchemaConnection): void => {
		const { table, columns, references, referenced_columns } = connection;
		const same = connections.some(
			(c) =>
				c.table === table &&
				c.references === references &&
				c.columns.join('\0') === columns.join('\0') &&
				c.referenced_columns.join('\0') === referenced_columns.join('\0'),
		);
		if (!same) connections.push(connection);
	};
	const graph = fields.get('graph');
	const { nodes, relationships } =
		graph?.kind === 'graph' && graph.value !== null
			? graph.value
			: { nodes: [], relationships: [] };
	const named = (column: string | null | undefined): string[] => (column ? [column] : []);
	for (const { table, label, key, name, type, passage } of nodes)
		play(
			table,
			passage === null ? 'entities' : 'passages',
			passage === null
				? { key: named(key), name: named(name), type: named(type) }
				: {
						key: named(key),
						document_key: named(passage.document),
						text: named(passage.text),
						title: named(passage.title),
						start: named(passage.start),
						end: named(passage.end),
					},
			pending('graph'),
			label,
		);
	/** A table's column naming a document, by the key the documents hold. */
	const naming = (table: string, column: string, suggested: boolean): void => {
		if (documents === undefined || docKey === null || table === documents) return;
		if (!holds(table, column) || !holds(documents, docKey)) return;
		join({
			table,
			columns: [column],
			references: documents,
			referenced_columns: [docKey],
			link: 'document',
			suggested,
		});
	};
	if (items !== undefined && docKey !== null) naming(items, docKey, pending('search.doc_key'));
	for (const { table } of places('diarization')) naming(table, 'doc_id', pending('diarization'));
	for (const { table, passage } of nodes)
		if (passage !== null) naming(table, passage.document, pending('graph'));

	const labelled = new Map(nodes.map((node) => [node.label, node]));
	for (const { table, type, source, target, source_key, target_key, kind } of relationships) {
		const [from, to] = [labelled.get(source), labelled.get(target)];
		play(
			table,
			Boolean(from?.passage) === Boolean(to?.passage) ? 'relationships' : 'mentions',
			{ source: named(source_key), target: named(target_key), type: named(kind) },
			pending('graph'),
			type,
		);
		for (const [column, end] of [
			[source_key, from],
			[target_key, to],
		] as const)
			// A table naming its own rows needs no wire to itself: its relationship is among its roles.
			if (
				end !== undefined &&
				end.table !== table &&
				holds(table, column) &&
				holds(end.table, end.key)
			)
				join({
					table,
					columns: [column],
					references: end.table,
					referenced_columns: [end.key],
					link: 'graph',
					suggested: pending('graph'),
				});
	}

	return {
		...schema,
		connections,
		tables: schema.tables.map((table) => ({ ...table, roles: roles.get(table.name) ?? [] })),
	};
}
