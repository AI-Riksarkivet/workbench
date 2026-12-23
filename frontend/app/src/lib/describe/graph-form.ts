/**
 * A graph as a person states it: its node types and the relationships between them, changed one part at a time, with the
 * columns each part could be read from. What it lets a person choose is what the save takes
 * (`workbench.lancekit.descriptor.validate_descriptor`): a key of text or whole numbers, and for a relationship's end only
 * a column of the type of the key it names. Pure.
 */
import type {
	GraphDecl,
	GraphNodesDecl,
	GraphRelationshipsDecl,
} from '@workbench/explorer-api/descriptor';
import type { SchemaField, SchemaTable } from '#lib/api/datasets.api.ts';

/** A table as the form reads it. */
export type FormTable = Pick<SchemaTable, 'name' | 'fields' | 'primary_key'>;

export const NO_GRAPH_YET: GraphDecl = { nodes: [], relationships: [] };

/** What a node type or a relationship may be called: a word, since a query names it, and no digit first. The save's own
 *  rule (`GRAPH_NAME`), whose `\w` is these characters. */
const NAME = /^(?!\p{Nd})[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}]{1,64}$/u;

const isWhole = (field: SchemaField): boolean => /^u?int(8|16|32|64)$/.test(field.arrow_type);
const isNumber = (field: SchemaField): boolean =>
	isWhole(field) || ['halffloat', 'float', 'double'].includes(field.arrow_type);
const HOLDS = {
	key: (field: SchemaField) => field.text || isWhole(field),
	text: (field: SchemaField) => field.text,
	whole: isWhole,
	number: isNumber,
} as const;

const tableOf = (tables: readonly FormTable[], name: string): FormTable | undefined =>
	tables.find((table) => table.name === name);
const names = (fields: readonly SchemaField[]): string[] => fields.map((field) => field.name);

/** The columns of `table` that hold what a part of the graph takes. */
export const columnsFor = (
	tables: readonly FormTable[],
	table: string,
	holds: keyof typeof HOLDS,
): string[] => names(tableOf(tables, table)?.fields.filter(HOLDS[holds]) ?? []);

const typeOf = (field: SchemaField | undefined): string | null =>
	field === undefined ? null : field.text ? 'text' : field.arrow_type;

/** The columns of `table` that could name a node of the type called `label`: those of its key's own type. */
export function endColumns(
	tables: readonly FormTable[],
	graph: GraphDecl,
	table: string,
	label: string,
): string[] {
	const node = graph.nodes.find((n) => n.label === label);
	const key = node && tableOf(tables, node.table)?.fields.find((f) => f.name === node.key);
	const type = typeOf(key);
	return type === null
		? []
		: names(tableOf(tables, table)?.fields.filter((f) => typeOf(f) === type) ?? []);
}

/** A table's name as a node type is called: `ship_crews` is `ShipCrews`. */
const asLabel = (table: string): string =>
	table
		.replace(/^[^\p{L}]+/u, '')
		.split(/[^\p{L}\p{M}\p{Nd}]+/u)
		.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
		.join('') || 'Node';

/** `name`, or the first of `name2`, `name3`… nobody in `taken` is called, whatever its case. */
function unused(name: string, taken: readonly string[]): string {
	const held = new Set(taken.map((t) => t.toLowerCase()));
	let free = name;
	for (let n = 2; held.has(free.toLowerCase()); n++) free = `${name}${n}`;
	return free;
}

/** Which columns of a passage's table say what it is of, none of them said yet. */
export const UNSAID_PASSAGE = { document: '', text: '', title: null, start: null, end: null };

/** What a node type of `table`'s rows opens with: its key where the table states one or one column is named as an id, and
 *  a name where a column is called so. A passage given another table (`was`) is one still, its columns to be said. */
export function nodeOver(
	table: string,
	tables: readonly FormTable[],
	was: Pick<GraphNodesDecl, 'passage'> = { passage: null },
): Omit<GraphNodesDecl, 'label'> {
	const keys = columnsFor(tables, table, 'key');
	const stated = tableOf(tables, table)?.primary_key ?? [];
	const ids = keys.filter((column) => /(^|_)id$/i.test(column));
	const key = stated.length === 1 ? stated[0]! : ids.length === 1 ? ids[0]! : '';
	const name = keys.find((column) => /^(name|title|label)$/i.test(column)) ?? null;
	return { table, key, name, type: null, rank: null, passage: was.passage && UNSAID_PASSAGE };
}

export function addNode(graph: GraphDecl, tables: readonly FormTable[]): GraphDecl {
	const used = new Set(graph.nodes.map((node) => node.table));
	const table = (tables.find((t) => !used.has(t.name)) ?? tables[0])?.name ?? '';
	const label = unused(
		asLabel(table),
		graph.nodes.map((node) => node.label),
	);
	return { ...graph, nodes: [...graph.nodes, { label, ...nodeOver(table, tables) }] };
}

export function addRelationship(graph: GraphDecl, tables: readonly FormTable[]): GraphDecl {
	const [from, to] = [graph.nodes[0], graph.nodes[1] ?? graph.nodes[0]];
	const inNodes = new Set(graph.nodes.map((node) => node.table));
	const table = (tables.find((t) => !inNodes.has(t.name)) ?? tables[0])?.name ?? '';
	const added: GraphRelationshipsDecl = {
		type: unused(
			'RELATES_TO',
			graph.relationships.map((r) => r.type),
		),
		table,
		source: from?.label ?? '',
		target: to?.label ?? '',
		source_key: '',
		target_key: '',
		kind: null,
		description: null,
	};
	return { ...graph, relationships: [...graph.relationships, added] };
}

/** Whether a node type of `graph` but the one at `index` is called `name`, in whatever case. */
export const isHeld = (graph: GraphDecl, index: number, name: string): boolean =>
	graph.nodes.some((node, i) => i !== index && node.label.toLowerCase() === name.toLowerCase());

/** `graph` with the node type at `index` called `typed`, or `before`, the name it had, while another holds that one: were
 *  two called alike for as much as a keystroke, whose relationships are whose could no longer be told. */
export const nameNode = (
	graph: GraphDecl,
	index: number,
	typed: string,
	before: string,
): GraphDecl => changeNode(graph, index, { label: isHeld(graph, index, typed) ? before : typed });

/** `graph` with the node type at `index` changed; the relationships that name it follow it to a new name, which no other
 *  holds (`nameNode`). */
export function changeNode(
	graph: GraphDecl,
	index: number,
	change: Partial<GraphNodesDecl>,
): GraphDecl {
	const was = graph.nodes[index];
	if (was === undefined) return graph;
	const now = { ...was, ...change };
	const follow = (label: string): string => (label === was.label ? now.label : label);
	return {
		nodes: graph.nodes.map((node, i) => (i === index ? now : node)),
		relationships: graph.relationships.map((r) => ({
			...r,
			source: follow(r.source),
			target: follow(r.target),
		})),
	};
}

export const changeRelationship = (
	graph: GraphDecl,
	index: number,
	change: Partial<GraphRelationshipsDecl>,
): GraphDecl => ({
	...graph,
	relationships: graph.relationships.map((r, i) => (i === index ? { ...r, ...change } : r)),
});

/** `graph` without the node type at `index`, nor the relationships that could then meet nothing. */
export function dropNode(graph: GraphDecl, index: number): GraphDecl {
	const label = graph.nodes[index]?.label;
	return {
		nodes: graph.nodes.filter((_, i) => i !== index),
		relationships: graph.relationships.filter((r) => r.source !== label && r.target !== label),
	};
}

export const dropRelationship = (graph: GraphDecl, index: number): GraphDecl => ({
	...graph,
	relationships: graph.relationships.filter((_, i) => i !== index),
});

/** What is wrong with a node type's or a relationship's name, or null. */
export const nameProblem = (name: string): string | null =>
	NAME.test(name) ? null : 'One word of letters, digits and _, starting with a letter';

/** What of `graph` is still to be said before it can be saved, each named by the part it is of. */
export function unfinished(graph: GraphDecl): string[] {
	const parts = (called: string, name: string, needs: Record<string, string>): string[] => [
		...(nameProblem(name) === null
			? []
			: [`${called} ${name || 'with no name'}: a name of one word`]),
		...Object.entries(needs)
			.filter(([, value]) => value === '')
			.map(([what]) => `${name}: ${what}`),
	];
	return [
		...(graph.nodes.some((node) => node.passage === null) ? [] : ['A node type the graph draws']),
		...graph.nodes.flatMap((node) =>
			parts('Node type', node.label, {
				'its table': node.table,
				'its key': node.key,
				...(node.passage && {
					'the document its rows are of': node.passage.document,
					'its text': node.passage.text,
				}),
			}),
		),
		...graph.relationships.flatMap((r) =>
			parts('Relationship', r.type, {
				'its table': r.table,
				[`the column naming its ${r.source}`]: r.source_key,
				[`the column naming its ${r.target}${r.source === r.target ? ' at the other end' : ''}`]:
					r.target_key,
			}),
		),
	];
}

/** A graph in a line: its node types and how many relationships. */
export function graphText({ nodes, relationships }: GraphDecl): string {
	const labels = nodes.map((node) => node.label).join(', ');
	const types = relationships.map((r) => r.type).join(', ');
	return types === '' ? labels : `${labels}; ${types}`;
}
