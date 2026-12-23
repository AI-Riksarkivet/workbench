/**
 * The text of a query of Cypher as the panel handles it: a name written so that Cypher takes it, and the questions the graph
 * a dataset's description states suggests, written in its own node types, relationships and columns and never in a name of
 * the workbench's. Pure.
 */
import type {
	GraphDecl,
	GraphNodesDecl,
	GraphRelationshipsDecl,
} from '@workbench/explorer-api/descriptor';
import { drawnTypes } from '#lib/graph/graph-declared.ts';
import { relationName } from '#lib/graph/graph-words.ts';
import { answerable, unread, type Example, type QueryTable } from './sql-text.ts';

/** `name` as Cypher takes it: a plain word as it is, anything else between backticks, a backtick doubled. */
export const cypherName = (name: string): string =>
	/^[A-Za-z_]\w*$/.test(name) ? name : `\`${name.replaceAll('`', '``')}\``;

/** Why Cypher does not read the column `name` where SQL does; null where both do. The engine takes what follows a `.` for a
 *  name of its own, in backticks or not (lance-csr 0.20.0). */
export const pastDot = (name: string): string | null =>
	name.includes('.') ? 'has a dot in its name, past which Cypher does not read' : null;

const readable = (column: string | null): column is string =>
	column !== null && unread({ name: column }) === null && pastDot(column) === null;
const property = (as: string, column: string): string => `${as}.${cypherName(column)}`;

/** The column a node is called by, or null where no query can read it. */
const called = (of: GraphNodesDecl): string | null =>
	[of.name, of.key].find((column) => readable(column)) ?? null;

/** Those of `names` a query can read, each once, as columns of `as`. */
const columns = (as: string, names: readonly (string | null)[]): string[] => [
	...new Set(names.filter(readable).map((name) => property(as, name))),
];

/** Those columns of the node `as` beside its key, which the node itself answers, and so does a relationship it is an end of. */
const beside = (as: string, of: GraphNodesDecl, names: readonly (string | null)[]): string[] =>
	columns(
		as,
		names.filter((name) => name !== of.key),
	);

/** The pattern of the node `as`; one node, told by its name, where `$name` says which. */
const node = (as: string, of: GraphNodesDecl, one = false): string =>
	`(${as}:${cypherName(of.label)}${one ? ` {${cypherName(called(of)!)}: $name}` : ''})`;

/** A relationship of `graph` with the two node types it joins, each by its declaration. */
interface Joined {
	of: GraphRelationshipsDecl;
	from: GraphNodesDecl;
	to: GraphNodesDecl;
}

/** The relationships between nodes a query can tell by their names. */
function joined(graph: GraphDecl): Joined[] {
	const by = new Map(graph.nodes.map((each) => [each.label, each]));
	return graph.relationships.flatMap((of) => {
		const [from, to] = [by.get(of.source), by.get(of.target)];
		return from && to && called(from) !== null && called(to) !== null ? [{ of, from, to }] : [];
	});
}

/** Which nodes `join` relates, and what one of them is related to. The relationship is returned whole, so it is drawn with
 *  its two nodes, and no other between them is. The nodes are not returned as well, which on a graph of 200,000 with
 *  1,000,000 relationships takes the first question past the 336 MiB a query may hold. As it is, what it holds there
 *  follows the length of the nodes' keys, which both ends are looked up by: 293 MiB where a key is 7 characters, 314 at 14,
 *  356 at 24 and 388 at 36, a UUID's, so that with keys that long it is refused (`docs/PERFORMANCE.md` § A graph asked in
 *  Cypher). Where no query answers it `whole`, its nodes are returned with what it says. */
function related({ of, from, to }: Joined, whole: boolean): { each: Example; one: Example } {
	const says = [of.kind, of.description];
	const text = (one: boolean): string => {
		// Among nodes of one type either end may be the one asked for.
		const arrow = one && from === to ? '-' : '->';
		const [a, b] = [one ? [] : beside('a', from, [from.name]), beside('b', to, [to.name])];
		const told = whole ? [...a, 'r', ...b] : ['a', ...a, ...columns('r', says), 'b', ...b];
		return `MATCH ${node('a', from, one)}-[r:${cypherName(of.type)}]${arrow}${node('b', to)}\nRETURN ${told.join(', ')}\nLIMIT 50`;
	};
	// `SAILED_TO` is "sailed to"; a type that says only that two are related is not a word for how.
	const kind = relationName(of.type, '');
	const ends = from === to ? from.label : `${from.label} and ${to.label}`;
	const about = `Each ${kind ? `“${kind}” ` : ''}relationship${says.some(readable) ? ', with what it says' : ''}`;
	return {
		each: {
			title: kind ? `${from.label} ${kind} ${to.label}` : `How are ${ends} nodes related?`,
			about: `${about}.`,
			text: text(false),
		},
		one: {
			title: kind ? `One ${from.label} ${kind} …` : `What is one ${from.label} related to?`,
			about: `${about}, of the ${from.label} you name.`,
			text: text(true),
		},
	};
}

/** Where the nodes `join` relates to a passage are found, and which are found with one of them. Each is read as rows, and so
 *  returns names and no node: a drawing shows neither a passage nor how many two share. A passage is counted once, as two
 *  nodes may have one name. */
function foundIn({ of, from, to }: Joined): Example[] {
	const [found, passage] = from.passage === null ? [from, to] : [to, from];
	if (passage.passage === null || found.passage !== null) return [];
	const type = `[:${cypherName(of.type)}]`;
	const [out, back] = from === found ? [`-${type}->`, `<-${type}-`] : [`<-${type}-`, `-${type}->`];
	const { document, start, text } = passage.passage;
	const where = [...columns('a', [called(found)]), ...columns('p', [document, start, text])];
	const together = [...columns('b', [called(found)]), 'count(DISTINCT p) AS shared'];
	return [
		{
			title: `Where is each ${found.label} found?`,
			about: 'The words of the passages each is related to, by document.',
			text: `MATCH ${node('a', found)}${out}${node('p', passage)}\nRETURN ${where.join(', ')}\nLIMIT 50`,
		},
		{
			title: `What is found together with one ${found.label}?`,
			about: `Those in the same passages as the ${found.label} you name, the most passages first.`,
			text: `MATCH ${node('a', found, true)}${out}${node('p', passage)}${back}${node('b', found)}\nRETURN ${together.join(', ')}\nORDER BY shared DESC\nLIMIT 25`,
		},
	];
}

/** What one node type alone answers: its nodes, the most mentioned where a column says how much each is, its kinds, and
 *  those a word names. */
function about(of: GraphNodesDecl): Example[] {
	if (called(of) === null) return [];
	const a = node('a', of);
	const shown = ['a', ...beside('a', of, [of.name, of.type, of.rank])].join(', ');
	const order = readable(of.rank) ? `\nORDER BY ${property('a', of.rank)} DESC` : '';
	return [
		{
			...(readable(of.rank)
				? {
						title: `Which ${of.label} nodes are mentioned most?`,
						about: `The highest ${of.rank} first.`,
					}
				: { title: `Which ${of.label} nodes are there?`, about: 'Any 25 of them.' }),
			text: `MATCH ${a}\nRETURN ${shown}${order}\nLIMIT 25`,
		},
		...(readable(of.type)
			? [
					{
						title: `What kinds of ${of.label} are there?`,
						about: `How many there are of each ${of.type}.`,
						text: `MATCH ${a}\nRETURN ${property('a', of.type)}, count(a) AS n\nORDER BY n DESC\nLIMIT 25`,
					},
				]
			: []),
		...(readable(of.name)
			? [
					{
						title: `Find ${of.label} by a word`,
						about: `Those whose ${of.name} holds the word you give.`,
						text: `MATCH ${a}\nWHERE toLower(${property('a', of.name)}) CONTAINS toLower($word)\nRETURN ${shown}${order}\nLIMIT 25`,
					},
				]
			: []),
	];
}

/** The most relationships and node types the questions are about, so those of a graph of many still read as a short list. */
const MOST = 3;

/** The questions `graph` suggests, its tables being among `tables`. The panel opens on the first, which runs as it stands:
 *  the nodes of one type, which cost little on a graph of any size and draw whatever relates them, where a relationship's
 *  two ends are looked up among every node (`docs/PERFORMANCE.md` § A graph asked in Cypher). Then its relationships, what
 *  is asked of a node one names, and what else its node types answer. */
export function questionsOf(graph: GraphDecl | null, tables: readonly QueryTable[]): Example[] {
	if (graph === null) return [];
	const joins = joined(graph);
	// A relationship is answered whole where each column of its table is.
	const whole = ({ table }: GraphRelationshipsDecl): boolean =>
		(tables.find(({ name }) => name === table)?.columns ?? []).every(
			(column) => answerable(column) && readable(column.name),
		);
	const between = joins
		.filter(({ from, to }) => from.passage === null && to.passage === null)
		.slice(0, MOST)
		.map((join) => related(join, whole(join.of)));
	const nodes = drawnTypes(graph).slice(0, MOST).flatMap(about);
	return [
		...nodes.slice(0, 1),
		...between.map(({ each }) => each),
		...between.slice(0, 1).map(({ one }) => one),
		...joins.flatMap(foundIn).slice(0, 2),
		...nodes.slice(1),
	];
}
