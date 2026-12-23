/**
 * What a query may name of a dataset, and what the names a statement gives stand for: in SQL the dataset's tables and their
 * aliases, in Cypher the node types and relationships of the graph its description states and the variables of those. Read
 * from the statement's words alone (`./words.ts`), so one half written is read too. The names offered at the caret
 * (`./completions.ts`), the list beside the editor and what the panel knows of a value a statement waits for are made of it.
 * Pure.
 */
import type { GraphDecl, GraphRelationshipsDecl } from '@workbench/explorer-api/descriptor';
import type { Given, Language } from '#lib/api/query.api.ts';
import { cypherName, pastDot } from './cypher-text.ts';
import { quoted, unread, type QueryColumn, type QueryTable } from './sql-text.ts';
import { isKeyword, wordsOf, type Word } from './words.ts';

/** What a dataset's queries are asked of. */
export interface Askable {
	tables: readonly QueryTable[];
	/** The graph its description states; where there is none, nothing is asked in Cypher. */
	graph: GraphDecl | null;
}

/** A column as a query names it. */
export interface Property {
	column: QueryColumn;
	/** Its name as the language takes it. */
	written: string;
	/** Why no query can read it; null where one can. */
	unread: string | null;
}

/** A table, a node type or a relationship, as a query names it. */
export interface Nameable {
	kind: 'table' | 'node' | 'relationship';
	name: string;
	written: string;
	/** The rows of its table, and of a relationship the two node types it joins. */
	rows: number;
	joins: string | null;
	properties: readonly Property[];
	/** The column a node is called by, whose values the graph's search finds; null for a passage, which it finds none of. */
	called: string | null;
}

/** Everything a query in `language` may name. */
export function nameables(language: Language, { tables, graph }: Askable): Nameable[] {
	if (language === 'sql')
		return tables.map(({ name, row_count, columns }) => ({
			kind: 'table',
			name,
			written: quoted(name),
			rows: row_count,
			joins: null,
			properties: columns.map((column) => ({
				column,
				written: quoted(column.name),
				unread: unread(column),
			})),
			called: null,
		}));
	const held = new Map(tables.map((table) => [table.name, table]));
	const of = (table: string, unshared: (column: QueryColumn) => string | null = () => null) => ({
		rows: held.get(table)?.row_count ?? 0,
		properties: (held.get(table)?.columns ?? []).map((column) => ({
			column,
			written: cypherName(column.name),
			unread: unread(column) ?? pastDot(column.name) ?? unshared(column),
		})),
	});
	const keys = (one: GraphRelationshipsDecl) => [one.source_key, one.target_key];
	/** Why a query does not read a column of `one`: a type that joins several pairs is asked with the two keys of each and the
	 *  columns all its tables hold alike (`_shared_columns` in `viewer.services.query_process`). */
	const unsharedOf =
		(one: GraphRelationshipsDecl) =>
		({ name, arrow_type }: QueryColumn): string | null => {
			if (keys(one).includes(name)) return null;
			const types = graph!.relationships
				.filter(({ type }) => type.toLowerCase() === one.type.toLowerCase())
				.map((each) =>
					keys(each).includes(name)
						? undefined
						: held.get(each.table)?.columns.find((column) => column.name === name)?.arrow_type,
				);
			const whose = `${one.type}’${/s$/i.test(one.type) ? '' : 's'} tables`;
			if (types.includes(undefined)) return `is held by only some of ${whose}`;
			return types.every((type) => type === arrow_type)
				? null
				: `is of another type in some of ${whose}`;
		};
	return [
		...(graph?.nodes ?? []).map((node): Nameable => ({
			kind: 'node',
			name: node.label,
			written: cypherName(node.label),
			joins: null,
			called: node.passage === null ? node.name : null,
			...of(node.table),
		})),
		...(graph?.relationships ?? []).map((related): Nameable => ({
			kind: 'relationship',
			name: related.type,
			written: cypherName(related.type),
			joins: `${related.source} → ${related.target}`,
			called: null,
			...of(related.table, unsharedOf(related)),
		})),
	];
}

/** What a statement calls something, and what that may be: nothing the dataset holds for a value it names. */
export interface Named {
	written: string;
	of: readonly Nameable[];
}

export const isName = (word: Word | undefined): word is Word =>
	word?.kind === 'word' || word?.kind === 'name';
export const isMark = (word: Word | undefined, marks: string): boolean =>
	word?.kind === 'mark' && marks.includes(word.text);

/** A name as the language tells it from another: SQL folds the case of one that stands in no quotes, Cypher of every one. */
export const folded = ({ kind, text }: Word, language: Language): string =>
	language === 'sql' && kind === 'name' ? text : text.toLowerCase();
/** A name the statement gives, as it writes it. */
const written = ({ kind, text }: Word, language: Language): string =>
	kind === 'word' ? text : language === 'sql' ? quoted(text) : cypherName(text);

const CLAUSES: Readonly<Record<Language, ReadonlySet<string>>> = {
	sql: new Set(
		'SELECT FROM JOIN ON USING WHERE GROUP HAVING ORDER LIMIT OFFSET UNION EXCEPT INTERSECT'.split(
			' ',
		),
	),
	cypher: new Set('MATCH WHERE RETURN WITH UNWIND ORDER SKIP LIMIT UNION'.split(' ')),
};

/** Whether `words[i]` opens a clause: the `WITH` of `STARTS WITH` opens none, nor does the `EXCEPT` of `* EXCEPT (no)`. */
function opens(words: readonly Word[], i: number, language: Language): boolean {
	const keyword = words[i]!.text.toUpperCase();
	const before = words[i - 1];
	const half =
		isKeyword(before, 'STARTS') ||
		isKeyword(before, 'ENDS') ||
		(keyword === 'EXCEPT' && isMark(before, '*'));
	return isKeyword(words[i], keyword) && CLAUSES[language].has(keyword) && !half;
}

/** The clause in force after each word, by the word that opens it: none at first, and in a bracket of SQL's, which may
 *  hold a statement of its own. */
export function clausesOf(words: readonly Word[], language: Language): string[] {
	const outer: string[] = [];
	let clause = '';
	return words.map((word, i) => {
		if (isMark(word, '([{')) {
			outer.push(clause);
			if (language === 'sql') clause = '';
		} else if (isMark(word, ')]}')) clause = outer.pop() ?? clause;
		else if (opens(words, i, language)) clause = word.text.toUpperCase();
		return clause;
	});
}

/** Whether `words[i]` ends one part of a statement and puts another to it, each with names of its own. */
export const endsPart = (words: readonly Word[], i: number, language: Language): boolean =>
	['UNION', 'EXCEPT', 'INTERSECT'].some((keyword) => isKeyword(words[i], keyword)) &&
	opens(words, i, language);

/** The words that may follow a table and are no alias of it. */
const AFTER_TABLE = new Set([
	...CLAUSES.sql,
	...'AS LEFT RIGHT FULL INNER CROSS NATURAL OUTER ASC DESC AND OR'.split(' '),
]);

/** Whether a table is named next in a statement of SQL whose words end at `i`. */
export const namesTable = (
	words: readonly Word[],
	clauses: readonly string[],
	i: number,
): boolean =>
	['FROM', 'JOIN'].includes(clauses[i] ?? '') &&
	(isMark(words[i], ',') || isKeyword(words[i], clauses[i]!));

function ofSql(words: readonly Word[], tables: readonly Nameable[]): Map<string, Named> {
	const scope = new Map<string, Named>();
	const clauses = clausesOf(words, 'sql');
	words.forEach((word, i) => {
		const next = words[i + 1];
		if (isKeyword(word, 'AS') && clauses[i] === 'SELECT' && isName(next))
			scope.set(folded(next, 'sql'), { written: written(next, 'sql'), of: [] });
		if (!namesTable(words, clauses, i) || !isName(next)) return;
		const of = tables.filter(({ name }) => name === folded(next, 'sql'));
		if (of.length === 0) return;
		const after = words[isKeyword(words[i + 2], 'AS') ? i + 3 : i + 2];
		const aliased =
			isName(after) && (after.kind === 'name' || !AFTER_TABLE.has(after.text.toUpperCase()));
		const called = aliased ? after : next;
		scope.set(folded(called, 'sql'), { written: written(called, 'sql'), of });
	});
	return scope;
}

/** What the pattern opened at `words[i]` calls the node or the relationship in it, and the types it says that is of. */
function patternAt(
	words: readonly Word[],
	i: number,
	held: readonly Nameable[],
): { variable: Word | null; typed: boolean; of: readonly Nameable[] } {
	const kind = isMark(words[i], '(') ? 'node' : 'relationship';
	const first = words[i + 1];
	const variable = isName(first) ? first : null;
	const types: string[] = [];
	for (let at = variable === null ? i + 1 : i + 2; isMark(words[at], ':|'); at += 1) {
		const type = words[at + 1];
		if (!isName(type)) continue;
		types.push(folded(type, 'cypher'));
		at += 1;
	}
	return {
		variable,
		typed: types.length > 0,
		of: held.filter(
			(each) =>
				each.kind === kind && (types.length === 0 || types.includes(each.name.toLowerCase())),
		),
	};
}

/** What is at hand past a WITH whose list is `list`: the names it gives and no other, each what it was in `scope` where it is
 *  given on whole, called the same or anew. */
function givenOn(list: readonly Word[], scope: ReadonlyMap<string, Named>): Map<string, Named> {
	const items: Word[][] = [[]];
	list.forEach((word, i) => {
		if (isMark(word, ',') && openIn(list.slice(0, i)).length === 0) items.push([]);
		else if (!isKeyword(word, 'DISTINCT')) items.at(-1)!.push(word);
	});
	const given = new Map<string, Named>();
	for (const item of items) {
		const as = item.findIndex((word) => isKeyword(word, 'AS'));
		const name = item[as + 1];
		if (!isName(name)) continue;
		const whole = as < 2 ? scope.get(folded(item[0]!, 'cypher')) : undefined;
		given.set(folded(name, 'cypher'), { written: written(name, 'cypher'), of: whole?.of ?? [] });
	}
	return given;
}

function ofCypher(words: readonly Word[], held: readonly Nameable[]): Map<string, Named> {
	let scope = new Map<string, Named>();
	const clauses = clausesOf(words, 'cypher');
	/** Where what the clause in force says begins. */
	let from = 0;
	words.forEach((word, i) => {
		if (opens(words, i, 'cypher') && openIn(words.slice(0, i)).length === 0) {
			if (clauses[i - 1] === 'WITH') scope = givenOn(words.slice(from, i), scope);
			from = i + 1;
		}
		const next = words[i + 1];
		if (isKeyword(word, 'AS') && isName(next) && !scope.has(folded(next, 'cypher')))
			scope.set(folded(next, 'cypher'), { written: written(next, 'cypher'), of: [] });
		if (clauses[i] !== 'MATCH' || !isMark(word, '([')) return;
		const { variable, typed, of } = patternAt(words, i, held);
		// A variable says its type once, wherever it stands again.
		if (variable !== null && (typed || !scope.has(folded(variable, 'cypher'))))
			scope.set(folded(variable, 'cypher'), { written: written(variable, 'cypher'), of });
	});
	return scope;
}

/** Those of `words` that are of the part of the statement the caret stands in, past the first `at` of them. Away from it a
 *  set operation ends the part, but for one in a bracket passed on the way; past a bracket the caret stands in, the part
 *  around that goes on. */
function partAt(words: readonly Word[], at: number, language: Language): Word[] {
	const kept = (away: readonly number[], into: string, out: string): number[] => {
		let inner = 0;
		let ended = false;
		return away.filter((i) => {
			if (isMark(words[i], into)) inner += 1;
			else if (isMark(words[i], out) && inner > 0) inner -= 1;
			else if (isMark(words[i], out)) ended = false;
			else if (inner === 0 && endsPart(words, i, language)) ended = true;
			return !ended;
		});
	};
	const places = [...words.keys()];
	const before = kept(places.slice(0, at).toReversed(), ')]}', '([{').toReversed();
	return [...before, ...kept(places.slice(at), '([{', ')]}')].map((i) => words[i]!);
}

/** The names at hand past the first `at` of a statement's `words`, each with what it stands for, by the name as the language
 *  tells it from another. SQL names a table after the columns it asks of it; Cypher gives a name before it uses it. */
export const scopeOf = (
	words: readonly Word[],
	at: number,
	language: Language,
	held: readonly Nameable[],
): Map<string, Named> =>
	language === 'sql'
		? ofSql(partAt(words, at, language), held)
		: ofCypher(partAt(words.slice(0, at), at, language), held);

/** The brackets open where `words` end, the innermost last, each by its place among them. */
export function openIn(words: readonly Word[]): number[] {
	const open: number[] = [];
	words.forEach((word, i) => {
		if (isMark(word, '([{')) open.push(i);
		else if (isMark(word, ')]}')) open.pop();
	});
	return open;
}

/** What the braces opened at `words[brace]` tell apart: the node or the relationship of the pattern they stand in. */
export function told(
	words: readonly Word[],
	brace: number,
	held: readonly Nameable[],
): readonly Nameable[] {
	const pattern = openIn(words.slice(0, brace)).at(-1);
	return pattern === undefined ? [] : patternAt(words, pattern, held).of;
}

/** How `column`, one of `of` as its language takes it, is put at `at` in the statement `text`: after what the statement calls
 *  a node or a relationship of `of`, the one that may be the fewest others first, and by itself where a dot or a pattern
 *  says whose it is, or nothing is called so, as nothing is of a table. */
export function columnPut(
	column: string,
	of: Nameable,
	text: string,
	at: number,
	held: readonly Nameable[],
): string {
	const words = wordsOf(text, 'cypher').filter(({ kind }) => kind !== 'comment');
	const lead = words.filter(({ end }) => end <= at);
	const told = isMark(lead.at(-1), '{,') && isMark(lead[openIn(lead).at(-1) ?? -1], '{');
	if (told || isMark(lead.at(-1), '.')) return column;
	const [owner] = [...scopeOf(words, lead.length, 'cypher', held).values()]
		.filter((named) => named.of.includes(of))
		.sort((a, b) => a.of.length - b.of.length);
	return owner === undefined ? column : `${owner.written}.${column}`;
}

/** What a statement says of a value it waits for: what kind it is compared as, and the node type it is a node's name of. */
export interface Awaited {
	name: string;
	type: Given['type'];
	node: string | null;
}

const kindOf = ({ arrow_type }: QueryColumn): Given['type'] => {
	if (/^u?int\d+$/.test(arrow_type)) return 'integer';
	if (/^(halffloat|float|double|decimal)/.test(arrow_type)) return 'number';
	return arrow_type === 'bool' ? 'boolean' : 'text';
};

/** What `text` says of each `$name` it waits for a value of, in the order they first stand; the engine tells none apart by
 *  its case. One it says nothing of is text. */
export function awaited(text: string, language: Language, held: readonly Nameable[]): Awaited[] {
	const words = wordsOf(text, language).filter(({ kind }) => kind !== 'comment');
	/** The column that ends at `words[i]`, of what it may be of. */
	const columnAt = (i: number): { of: Nameable; column: QueryColumn } | null => {
		const word = words[i];
		if (!isName(word)) return null;
		const scope = scopeOf(words, i, language, held);
		const owner = words[i - 2];
		const named = [...scope.values()].flatMap(({ of }) => of);
		const from = word.member && isName(owner) ? scope.get(folded(owner, language))?.of : named;
		// A bare name is a column in SQL alone.
		if (from === undefined || (!word.member && language === 'cypher')) return null;
		return columnOf(from, word);
	};
	const columnOf = (from: readonly Nameable[], word: Word) => {
		for (const of of from) {
			const found = of.properties.find(({ column }) =>
				language === 'sql'
					? column.name === folded(word, language)
					: column.name.toLowerCase() === folded(word, language),
			);
			if (found) return { of, column: found.column };
		}
		return null;
	};
	const beside = (i: number): Omit<Awaited, 'name'> => {
		if (['LIMIT', 'SKIP', 'OFFSET'].some((keyword) => isKeyword(words[i - 1], keyword)))
			return { type: 'integer', node: null };
		let before = i - 1;
		while (isMark(words[before], '=<>!')) before -= 1;
		let after = i + 1;
		while (isMark(words[after], '=<>!')) after += 1;
		const brace = openIn(words.slice(0, i)).at(-1);
		const column =
			// `{name: $x}` tells a pattern's own column.
			isMark(words[i - 1], ':') &&
			brace !== undefined &&
			isMark(words[brace], '{') &&
			isName(words[i - 2])
				? columnOf(told(words, brace, held), words[i - 2]!)
				: before < i - 1
					? columnAt(before)
					: after > i + 1
						? columnAt(isMark(words[after + 1], '.') ? after + 2 : after)
						: null;
		if (column === null) return { type: 'text', node: null };
		const { of } = column;
		return {
			type: kindOf(column.column),
			node: of.kind === 'node' && of.called === column.column.name ? of.name : null,
		};
	};
	const found = new Map<string, Awaited>();
	words.forEach(({ kind, text: name }, i) => {
		if (kind === 'parameter' && !found.has(name.toLowerCase()))
			found.set(name.toLowerCase(), { name, ...beside(i) });
	});
	return [...found.values()];
}
