/**
 * Where the Schema panel's diagram draws each table's card and the wires between them: a function of the schema, the
 * panel's width and which cards are unfolded, so the same panel draws the same picture and a unit test holds it.
 *
 * Tables stand in columns by what they reference: the documents first, then what names a document (the items, a
 * recording's turns), then what names an item, and last a role table nothing connects. A knowledge graph's four tables
 * are a group of their own under the rest, on the same columns: its passages under the documents they name, its
 * mentions and relationships between the passages and the entities both name. So every reference but a rare one runs
 * between two columns side by side, its wire turning in the gutter between them, where no card is; one between columns
 * further apart goes over the cards of its group.
 *
 * Every height is a constant the card draws itself to (`SchemaCard.svelte`), so a wire meets the row of its field with
 * nothing measured. A table with neither a role nor a connection is listed and not drawn, except where the dataset
 * holds nothing else: a dataset nothing describes is still seen whole while its tables are few (`ALONE`).
 */
import type { SchemaConnection, SchemaField, SchemaTable } from '#lib/api/datasets.api.ts';

/** The fields a card shows before it folds the rest. */
export const FOLD = 12;
/** The indexes a card names; the list names every one. */
export const INDEX_LINES = 4;
/** The tables drawn where none has a role or a connection. */
const ALONE = 8;

/** A card's parts, in pixels: its head, a field's row, the line that unfolds the rest, an index's line (its section's
 *  own rule and padding beside it), the line of its fragments and deleted rows. */
export const PART = {
	head: 52,
	pad: 6,
	row: 22,
	fold: 26,
	index: 22,
	rule: 9,
	health: 28,
} as const;

const EDGE = 16;
const GAP = 20;
/** The graph's name, over its tables. */
const GROUP_HEAD = 32;
const LANE = 8;
const LEAST_GUTTER = 40;
const LEAST_CARD = 150;
const MOST_CARD = 304;
/** A lone column's card has the panel to itself. */
const MOST_ALONE = 440;

export interface CardPlan {
	table: SchemaTable;
	group: 'main' | 'graph';
	x: number;
	y: number;
	width: number;
	height: number;
	/** The fields drawn, in the table's order, and how many the fold holds. */
	fields: SchemaField[];
	folded: number;
	/** The middle of each drawn field's row, from the card's top. */
	rows: Map<string, number>;
}

export interface WirePlan {
	connection: SchemaConnection;
	/** The wire's corners, from the referencing field's row to the referenced one's. */
	points: [number, number][];
}

export interface Diagram {
	width: number;
	height: number;
	cards: CardPlan[];
	wires: WirePlan[];
	/** The ground under the knowledge graph's tables, its name at its top, where other tables stand above them. */
	graph: { x: number; y: number; width: number; height: number } | null;
	/** The tables listed under the diagram instead of drawn. */
	listed: SchemaTable[];
}

export interface Schema {
	tables: readonly SchemaTable[];
	connections: readonly SchemaConnection[];
}

const GRAPH_ROLES: ReadonlySet<string> = new Set([
	'entities',
	'relationships',
	'mentions',
	'passages',
]);

/** A knowledge graph's table, unless it is the dataset's documents or items too. */
const inGraph = (table: SchemaTable): boolean =>
	table.roles.length > 0 && table.roles.every((played) => GRAPH_ROLES.has(played.role));

const plays = (table: SchemaTable, role: string): boolean =>
	table.roles.some((played) => played.role === role);

/** The fields a card shows, in the table's order: all of them where they are few or it is unfolded, else those a wire
 *  meets or the key holds first, then those a role or an index names, then the rest. */
function fieldsShown(
	table: SchemaTable,
	connections: readonly SchemaConnection[],
	unfolded: boolean,
): SchemaField[] {
	if (unfolded || table.fields.length <= FOLD) return table.fields;
	const joined = new Set([
		...table.primary_key,
		...connections.flatMap((c) => [
			...(c.table === table.name ? c.columns : []),
			...(c.references === table.name ? c.referenced_columns : []),
		]),
	]);
	const named = new Set([
		...table.roles.flatMap((played) => Object.values(played.columns).flat()),
		...table.indexes.flatMap((index) => index.columns),
	]);
	const rank = (field: SchemaField): number =>
		joined.has(field.name) ? 0 : named.has(field.name) ? 1 : 2;
	const kept = new Set(
		[...table.fields]
			.sort((a, b) => rank(a) - rank(b))
			.slice(0, FOLD)
			.map((field) => field.name),
	);
	return table.fields.filter((field) => kept.has(field.name));
}

/** Each group's tables by column, left to right, before columns nothing stands in are closed up. */
function columnsOf(
	drawn: readonly SchemaTable[],
	connections: readonly SchemaConnection[],
): Map<string, number> {
	const columns = new Map<string, number>();
	const main = drawn.filter((table) => !inGraph(table));
	const held = new Set(main.map((table) => table.name));
	const columnOf = (name: string, seen: ReadonlySet<string> = new Set()): number => {
		const known = columns.get(name);
		if (known !== undefined) return known;
		const table = main.find((t) => t.name === name)!;
		if (plays(table, 'documents')) return 0;
		const named = connections
			.filter((c) => c.table === name && held.has(c.references) && !seen.has(c.references))
			.map((c) => columnOf(c.references, new Set([...seen, name])));
		if (named.length > 0) return 1 + Math.max(...named);
		return plays(table, 'items') ? 1 : 2;
	};
	for (const table of main) columns.set(table.name, columnOf(table.name));
	for (const table of drawn.filter(inGraph))
		columns.set(table.name, plays(table, 'passages') ? 0 : plays(table, 'entities') ? 2 : 1);
	const used = [...new Set(columns.values())].sort((a, b) => a - b);
	return new Map([...columns].map(([name, column]) => [name, used.indexOf(column)]));
}

function sized(
	table: SchemaTable,
	schema: Schema,
	unfolded: boolean,
	width: number,
): Omit<CardPlan, 'x' | 'y' | 'group'> {
	const fields = fieldsShown(table, schema.connections, unfolded);
	const rows = new Map(
		fields.map((field, i) => [field.name, PART.head + PART.pad + PART.row * (i + 0.5)]),
	);
	const lines = Math.min(table.indexes.length, INDEX_LINES + 1);
	return {
		table,
		width,
		fields,
		folded: table.fields.length - fields.length,
		rows,
		height:
			PART.head +
			PART.pad * 2 +
			PART.row * fields.length +
			(table.fields.length + table.fields_cut > FOLD ? PART.fold : 0) +
			(lines > 0 ? PART.rule + PART.index * lines : 0) +
			(table.fragments > 1 || table.deleted_rows > 0 ? PART.health : 0),
	};
}

/** Lay `schema` out in `width` pixels, with the cards named in `unfolded` showing every field; `every` draws every
 *  table, one with no role or connection too, so a role can be given to any of them. */
export function planDiagram(
	schema: Schema,
	{
		width,
		unfolded = new Set(),
		every = false,
	}: { width: number; unfolded?: ReadonlySet<string>; every?: boolean },
): Diagram {
	const joined = new Set(schema.connections.flatMap((c) => [c.table, c.references]));
	const byName = [...schema.tables].sort((a, b) => a.name.localeCompare(b.name));
	const related = byName.filter((table) => table.roles.length > 0 || joined.has(table.name));
	const alone = related.length === 0 && byName.length <= ALONE;
	const drawn = alone || every ? byName : related;
	const listed = alone || every ? [] : byName.filter((table) => !related.includes(table));

	const count = alone ? Math.min(drawn.length, 3) : 0;
	const columns = alone
		? new Map(drawn.map((table, i) => [table.name, i % count]))
		: columnsOf(drawn, schema.connections);
	const across = Math.max(0, ...columns.values()) + 1;
	const wired = schema.connections.filter((c) => columns.has(c.table) && columns.has(c.references));

	// A gutter holds a lane for each field its wires lead to: wires to one field share its lane.
	const lanes = Array.from({ length: across }, () => [] as string[]);
	const target = (c: SchemaConnection): string => `${c.references}\u0000${c.referenced_columns[0]}`;
	/** The gutters a wire turns in, each by the column at its right; gutter 0 is the diagram's left edge. */
	const turns = (c: SchemaConnection): [number, number] => {
		const from = columns.get(c.table)!;
		const to = columns.get(c.references)!;
		return from > to ? [from, to + 1] : from < to ? [from + 1, to] : [from, from];
	};
	for (const c of wired)
		for (const gutter of new Set(turns(c)))
			if (!lanes[gutter]!.includes(target(c))) lanes[gutter]!.push(target(c));

	const gutters = lanes.map((held, i) =>
		i === 0
			? EDGE + (held.length > 0 ? LANE * (held.length + 1) : 0)
			: Math.max(LEAST_GUTTER, LANE * (held.length + 3)),
	);
	const taken = gutters.reduce((sum, w) => sum + w, 0) + EDGE;
	const cardWidth = Math.max(
		LEAST_CARD,
		Math.min(across === 1 ? MOST_ALONE : MOST_CARD, Math.floor((width - taken) / across)),
	);
	const whole = taken + cardWidth * across;
	const xs = gutters.map(
		(_, i) => gutters.slice(0, i + 1).reduce((sum, w) => sum + w, 0) + cardWidth * i,
	);

	const cards: CardPlan[] = [];
	const tops = { main: EDGE, graph: 0 };
	let bottom = EDGE;
	const place = (group: CardPlan['group'], tables: readonly SchemaTable[]): void => {
		const next = Array.from({ length: across }, () => tops[group]);
		const first = (table: SchemaTable): number =>
			plays(table, 'items') || plays(table, 'mentions') ? 0 : 1;
		for (const table of [...tables].sort((a, b) => first(a) - first(b))) {
			const column = columns.get(table.name)!;
			const card = sized(table, schema, unfolded.has(table.name), cardWidth);
			cards.push({ ...card, group, x: xs[column]!, y: next[column]! });
			next[column]! += card.height + GAP;
		}
		bottom = Math.max(...next) - GAP;
	};
	const graph = drawn.filter(inGraph);
	const main = drawn.filter((table) => !inGraph(table));
	if (main.length > 0) place('main', main);
	const grounded = main.length > 0 && graph.length > 0;
	const ground = bottom + GAP;
	if (graph.length > 0) {
		tops.graph = grounded ? ground + GROUP_HEAD : EDGE;
		place('graph', graph);
	}

	const at = new Map(cards.map((card) => [card.table.name, card]));
	const lane = (gutter: number, c: SchemaConnection): number => {
		const held = lanes[gutter]!;
		const middle =
			gutter === 0
				? xs[0]! - LANE * ((held.length + 1) / 2) - 4
				: xs[gutter]! - gutters[gutter]! / 2;
		return middle + LANE * (held.indexOf(target(c)) - (held.length - 1) / 2);
	};
	const wires = wired.map((connection): WirePlan => {
		const from = at.get(connection.table)!;
		const to = at.get(connection.references)!;
		const y1 = from.y + (from.rows.get(connection.columns[0]!) ?? PART.head / 2);
		const y2 = to.y + (to.rows.get(connection.referenced_columns[0]!) ?? PART.head / 2);
		const [out, back] = turns(connection);
		const leftward = columns.get(connection.table)! >= columns.get(connection.references)!;
		const x1 = leftward ? from.x : from.x + from.width;
		const x2 = from.x === to.x ? to.x : leftward ? to.x + to.width : to.x;
		const turn = lane(out, connection);
		if (out === back)
			return {
				connection,
				points: [
					[x1, y1],
					[turn, y1],
					[turn, y2],
					[x2, y2],
				],
			};
		// Between columns further apart: over the cards of the group it starts in.
		const over = tops[from.group] - GAP / 2;
		const end = lane(back, connection);
		return {
			connection,
			points: [
				[x1, y1],
				[turn, y1],
				[turn, over],
				[end, over],
				[end, y2],
				[x2, y2],
			],
		};
	});

	return {
		width: whole,
		height: drawn.length === 0 ? 0 : bottom + (grounded ? GAP / 2 : 0) + EDGE,
		cards,
		wires,
		graph: grounded
			? {
					x: EDGE / 2,
					y: ground,
					width: whole - EDGE,
					height: bottom + GAP / 2 - ground,
				}
			: null,
		listed,
	};
}
