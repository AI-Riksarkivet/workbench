/**
 * What may be asked of a graph in the Cypher console, written from the graph the dataset's description states: its own node
 * types, relationships and columns, and never a name of the workbench's. Pure.
 *
 * A name reaches a query quoted wherever it is not a plain word (`cypherName`), so a column called `full name` or `it's`
 * is asked for as it is. A column whose name holds a `.` cannot be read in a query at all (lance-csr 0.20.0 takes what
 * follows for another property, quoted or not), so no question names one.
 */
import type {
	GraphDecl,
	GraphNodesDecl,
	GraphRelationshipsDecl,
} from '@workbench/explorer-api/descriptor';
import { relationName } from './graph-words.ts';

/** A plain question, what it shows, and its Cypher. */
export interface Question {
	label: string;
	desc: string;
	query: string;
}

/** The node types a graph draws: every one but its passages, which locate the others. */
const drawn = (graph: GraphDecl | null): GraphNodesDecl[] =>
	graph?.nodes.filter((node) => node.passage === null) ?? [];

/** What the drawn node types are called, in the order the description states them. */
export const drawnLabels = (graph: GraphDecl | null): string[] =>
	drawn(graph).map((node) => node.label);

/** The drawn node types whose rows say no type of their own: a node of one is of the type its label names. */
export const labelTypes = (graph: GraphDecl | null): string[] =>
	drawn(graph)
		.filter((node) => node.type === null)
		.map((node) => node.label);

/** A name as Cypher takes it: a plain word as it is, anything else between backticks, a backtick doubled. */
const cypherName = (name: string): string =>
	/^[A-Za-z_]\w*$/.test(name) ? name : `\`${name.replaceAll('`', '``')}\``;

const node = (as: string, { label }: GraphNodesDecl): string => `(${as}:${cypherName(label)})`;
const property = (as: string, column: string): string => `${as}.${cypherName(column)}`;
const readable = (column: string | null): column is string =>
	column !== null && !column.includes('.');
/** The column a node is called by, or null where no query can read it. */
const called = (of: GraphNodesDecl): string | null =>
	[of.name, of.key].find((column) => readable(column)) ?? null;
/** The relationship of `graph` between two node types, each by its declaration; none where one of them cannot be read. */
interface Joined {
	of: GraphRelationshipsDecl;
	from: GraphNodesDecl;
	to: GraphNodesDecl;
}

function joined(graph: GraphDecl): Joined[] {
	const by = new Map(graph.nodes.map((n) => [n.label, n]));
	return graph.relationships.flatMap((of) => {
		const [from, to] = [by.get(of.source), by.get(of.target)];
		return from && to && called(from) !== null && called(to) !== null ? [{ of, from, to }] : [];
	});
}

/** Where the nodes `join` relates to a passage are found, and which are found together. */
function foundIn({ of, from, to }: Joined): Question[] {
	const [found, passage] = from.passage === null ? [from, to] : [to, from];
	if (passage.passage === null || found.passage !== null) return [];
	const name = property('a', called(found)!);
	const type = `[:${cypherName(of.type)}]`;
	const [out, back] = from === found ? [`-${type}->`, `<-${type}-`] : [`<-${type}-`, `-${type}->`];
	const { document, start } = passage.passage;
	const where = [document, start].filter(readable).map((column) => property('p', column));
	const answers = [name, ...where].join(', ');
	return [
		{
			label: `Where is each ${found.label} found?`,
			desc: 'The passages each is related to, by document.',
			query: `MATCH ${node('a', found)}${out}${node('p', passage)}\nRETURN ${answers} LIMIT 25`,
		},
		...(readable(found.key) && readable(passage.key)
			? [
					{
						label: `Which ${found.label} nodes are found together?`,
						desc: 'Pairs named in the same passages, the most passages first.',
						query: `MATCH ${node('a', found)}${out}${node('p', passage)}${back}${node('b', found)}\nWHERE ${property('a', found.key)} < ${property('b', found.key)}\nRETURN ${name}, ${property('b', called(found)!)}, count(${property('p', passage.key)}) AS shared ORDER BY shared DESC LIMIT 15`,
					},
				]
			: []),
	];
}

/** Which nodes `join` relates, and what each relationship says where it says something. */
function related({ of, from, to }: Joined): Question {
	const said = [of.kind, of.description].filter(readable).map((column) => property('r', column));
	const answers = [property('a', called(from)!), ...said, property('b', called(to)!)].join(', ');
	// `SAILED_TO` is "sailed to"; a type that says only that two are related is not a word for how.
	const kind = relationName(of.type, '');
	const ends = from === to ? from.label : `${from.label} and ${to.label}`;
	return {
		label: kind ? `${from.label} ${kind} ${to.label}` : `How are ${ends} nodes related?`,
		desc: `Each ${kind ? `“${kind}” ` : ''}relationship${said.length > 0 ? ', with what it says' : ''}.`,
		query: `MATCH ${node('a', from)}-[r:${cypherName(of.type)}]->${node('b', to)}\nRETURN ${answers} LIMIT 25`,
	};
}

/** What one node type alone answers: its kinds, its most mentioned, and those a word names. */
function about(of: GraphNodesDecl): Question[] {
	const name = called(of);
	if (name === null) return [];
	const a = node('a', of);
	const shown = [name, of.type, of.rank].filter(readable).map((column) => property('a', column));
	const order = readable(of.rank) ? ` ORDER BY ${property('a', of.rank)} DESC` : '';
	return [
		...(readable(of.rank)
			? [
					{
						label: `Which ${of.label} nodes are mentioned most?`,
						desc: `The highest ${of.rank} first.`,
						query: `MATCH ${a}\nRETURN ${shown.join(', ')}${order} LIMIT 20`,
					},
				]
			: []),
		...(readable(of.type) && readable(of.key)
			? [
					{
						label: `What kinds of ${of.label} are there?`,
						desc: `How many there are of each ${of.type}.`,
						query: `MATCH ${a}\nRETURN ${property('a', of.type)}, count(${property('a', of.key)}) AS n ORDER BY n DESC LIMIT 10`,
					},
				]
			: []),
		...(readable(of.name)
			? [
					{
						label: `Find ${of.label} by a word`,
						desc: 'Those whose name holds a word: edit the word in the query.',
						query: `MATCH ${a}\nWHERE toLower(${property('a', of.name)}) CONTAINS 'word'\nRETURN ${shown.join(', ')}${order} LIMIT 20`,
					},
				]
			: []),
	];
}

/** How many of a kind a list of questions holds, so a graph of many types still reads as a short list. */
const MOST = 3;

/** The questions the console offers of `graph`, the relationships' first. */
export function questionsOf(graph: GraphDecl | null): Question[] {
	if (graph === null) return [];
	const joins = joined(graph);
	return [
		...joins.flatMap(foundIn).slice(0, 2),
		...joins
			.filter(({ from, to }) => from.passage === null && to.passage === null)
			.slice(0, MOST)
			.map(related),
		...drawn(graph).slice(0, MOST).flatMap(about),
	];
}
