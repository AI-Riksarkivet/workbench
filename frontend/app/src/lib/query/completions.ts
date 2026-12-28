/**
 * What is offered to be written where the caret stands (`./code-editor.ts` lists it): what the dataset holds by the names a
 * query may use (`./scope.ts`), the names the statement gives, and the words and functions of its language that the engine
 * runs (lance-csr 0.20.0, each measured). It is judged by the words around the caret and never by a grammar, so a statement
 * half written is offered as much as a whole one. Pure.
 */
import type { Language } from '#lib/api/query.api.ts';
import {
	clausesOf,
	endsPart,
	folded,
	isMark,
	isName,
	namesTable,
	openIn,
	scopeOf,
	told,
	type Nameable,
	type Named,
} from './scope.ts';
import { quoted } from './sql-text.ts';
import { counted } from '#lib/words.ts';
import { isKeyword, wordsOf, type Word } from './words.ts';

export interface Suggestion {
	/** As it is written, which is how it is listed. */
	text: string;
	kind: Nameable['kind'] | 'column' | 'name' | 'word' | 'function';
	/** What is said beside it. */
	detail: string;
}

export interface Suggested {
	/** Where what is being typed begins, which a suggestion taken replaces. */
	from: number;
	options: Suggestion[];
}

const listOf = (kind: 'word' | 'function', names: string): Suggestion[] =>
	names.split(', ').map((text) => ({ text, kind, detail: '' }));

const SQL_WORDS = listOf(
	'word',
	'SELECT, DISTINCT, FROM, WHERE, GROUP BY, HAVING, ORDER BY, LIMIT, OFFSET, JOIN, LEFT JOIN, RIGHT JOIN, FULL JOIN, CROSS JOIN, ON, USING, AS, AND, OR, NOT, IN, BETWEEN, LIKE, ILIKE, IS NULL, IS NOT NULL, CASE, WHEN, THEN, ELSE, END, UNION, UNION ALL, EXCEPT, WITH, DESC, NULLS LAST, OVER, PARTITION BY, TRUE, FALSE, NULL',
);
const SQL_FUNCTIONS = listOf(
	'function',
	'count, sum, avg, min, max, median, stddev, approx_distinct, round, abs, ceil, floor, sqrt, power, length, lower, upper, trim, substr, replace, concat, split_part, contains, starts_with, regexp_like, coalesce, nullif, cast, date_trunc, date_part, to_char, array_length, array_agg, string_agg, unnest, row_number, rank, lag',
);
/** The words a query begins with: the engine takes no `OPTIONAL MATCH` there. */
const BEGINNINGS: Readonly<Record<Language, readonly Suggestion[]>> = {
	sql: listOf('word', 'SELECT, WITH'),
	cypher: listOf('word', 'MATCH, UNWIND, WITH, RETURN'),
};
/** In SQL, after a set operation and after what a WITH names, no WITH is taken but in a bracket. */
const SELECT = listOf('word', 'SELECT');

/** What may stand after a table a statement reads. */
const AFTER_TABLE = listOf(
	'word',
	'AS, WHERE, JOIN, LEFT JOIN, RIGHT JOIN, FULL JOIN, CROSS JOIN, ON, USING, GROUP BY, HAVING, ORDER BY, LIMIT, UNION, UNION ALL, EXCEPT',
);

const CYPHER_WORDS = listOf(
	'word',
	'MATCH, OPTIONAL MATCH, WHERE, RETURN, DISTINCT, WITH, UNWIND, ORDER BY, DESC, SKIP, LIMIT, AS, AND, OR, NOT, IN, CONTAINS, STARTS WITH, ENDS WITH, IS NULL, IS NOT NULL, CASE, WHEN, THEN, ELSE, END, UNION, UNION ALL, TRUE, FALSE, NULL',
);
const CYPHER_FUNCTIONS = listOf(
	'function',
	'count, collect, sum, avg, min, max, type, labels, keys, length, nodes, relationships, size, toLower, toUpper, trim, split, replace, substring, coalesce, toInteger, toFloat, toString, abs, round, floor, ceil, sqrt, head, last, range',
);
/** What may stand after a pattern. */
const AFTER_PATTERN = listOf('word', 'WHERE, RETURN, WITH, OPTIONAL MATCH, MATCH, UNWIND');

/** Each language's own words, by which the editor colours them: those offered, and those said without being. */
export const KEYWORDS: Readonly<Record<Language, ReadonlySet<string>>> = {
	sql: new Set([
		...SQL_WORDS.flatMap(({ text }) => text.split(' ')),
		...'ASC ALL ANY EXISTS FILTER FIRST FOLLOWING INNER INTERSECT INTERVAL NATURAL OUTER PRECEDING RANGE ROW ROWS UNBOUNDED VALUES'.split(
			' ',
		),
	]),
	cypher: new Set([...CYPHER_WORDS.flatMap(({ text }) => text.split(' ')), 'ALL', 'ASC']),
};

/** What is offered at a place, whether it is shown before a letter is typed or asked for, and the fewest letters it takes
 *  where another word may be meant. */
interface Offer {
	options: readonly Suggestion[];
	must?: boolean;
	least?: number;
}

/** The rest of the words that begin with `last`, where it is the first of two or three (`ORDER BY`). */
const restOf = (last: Word | undefined, words: readonly Suggestion[]): Suggestion[] =>
	last?.kind === 'word' && !last.member
		? words
				.filter(({ text }) => text.startsWith(`${last.text.toUpperCase()} `))
				.map((word) => ({ ...word, text: word.text.slice(last.text.length + 1) }))
		: [];

/** The words a query may begin with, where one does after `lead`: at the start of the statement, past a set operation and,
 *  in SQL, in a bracket and past what a WITH names. */
function beginningsAt(lead: readonly Word[], language: Language): readonly Suggestion[] {
	const last = lead.at(-1);
	const before = lead.at(-2);
	if (last === undefined) return BEGINNINGS[language];
	const added = endsPart(lead, lead.length - (isKeyword(last, 'ALL') ? 2 : 1), language);
	if (language === 'cypher') return added ? BEGINNINGS.cypher : [];
	if (isMark(last, '(')) {
		const holds =
			beginningsAt(lead.slice(0, -1), 'sql').length > 0 ||
			namesTable(lead, clausesOf(lead, 'sql'), lead.length - 2) ||
			['AS', 'IN', 'EXISTS'].some((keyword) => isKeyword(before, keyword));
		return holds ? BEGINNINGS.sql : [];
	}
	const opened = isMark(last, ')') ? openIn(lead.slice(0, -1)).at(-1) : undefined;
	const named = opened !== undefined && isKeyword(lead[opened - 1], 'AS');
	return added || named ? SELECT : [];
}

/** The columns of `of` a query can read, each once, with the types it is of and, past one, whose it is. */
function columnsOf(of: readonly Nameable[]): Suggestion[] {
	const found = new Map<string, { types: Set<string>; owners: Set<string> }>();
	for (const { name, properties } of of)
		for (const { written, column, unread } of properties) {
			if (unread !== null) continue;
			const held = found.get(written) ?? { types: new Set(), owners: new Set() };
			held.types.add(column.arrow_type);
			held.owners.add(name);
			found.set(written, held);
		}
	return [...found].map(([text, { types, owners }]) => ({
		text,
		kind: 'column',
		detail: [[...types].join(', '), ...(of.length > 1 ? [[...owners].join(', ')] : [])].join(' · '),
	}));
}

const namedBy = (scope: ReadonlyMap<string, Named>): Suggestion[] =>
	[...scope.values()].map(({ written, of }) => ({
		text: written,
		kind: 'name',
		detail: [...new Set(of.map(({ name }) => name))].slice(0, 3).join(', '),
	}));

/** Each of `held`, by its name: the relationships of one type once, with everything they join. */
function listed(held: readonly Nameable[]): Suggestion[] {
	const found = new Map<string, { kind: Nameable['kind']; said: string[] }>();
	for (const { written, kind, joins, rows } of held) {
		const each = found.get(written) ?? { kind, said: [] };
		each.said.push(joins ?? counted(rows, 'row'));
		found.set(written, each);
	}
	return [...found].map(([text, { kind, said }]) => ({ text, kind, detail: said.join(', ') }));
}

function inSql(
	lead: readonly Word[],
	scope: ReadonlyMap<string, Named>,
	tables: readonly Nameable[],
): Offer | null {
	const clauses = clausesOf(lead, 'sql');
	if (namesTable(lead, clauses, lead.length - 1)) {
		// What a WITH names is read as a table is.
		const own = lead.flatMap((word, i): Suggestion[] =>
			isName(word) && isKeyword(lead[i + 1], 'AS') && isMark(lead[i + 2], '(')
				? [{ text: word.kind === 'name' ? quoted(word.text) : word.text, kind: 'name', detail: '' }]
				: [],
		);
		return { options: [...own, ...listed(tables)], must: true };
	}
	// One letter after a table is as likely what the statement will call it.
	if (['FROM', 'JOIN'].includes(clauses.at(-1) ?? '')) return { options: AFTER_TABLE, least: 2 };
	const read = [...new Set([...scope.values()].flatMap(({ of }) => of))];
	return {
		options: [
			...columnsOf(read.length > 0 ? read : tables),
			...namedBy(scope),
			...SQL_FUNCTIONS,
			...SQL_WORDS,
		],
	};
}

function inCypher(
	lead: readonly Word[],
	scope: ReadonlyMap<string, Named>,
	held: readonly Nameable[],
): Offer | null {
	const last = lead.at(-1);
	const inside = openIn(lead).at(-1);
	const bracket = inside === undefined ? undefined : lead[inside];
	if (clausesOf(lead, 'cypher').at(-1) !== 'MATCH')
		return { options: [...namedBy(scope), ...CYPHER_FUNCTIONS, ...CYPHER_WORDS] };
	if (inside === undefined) return { options: AFTER_PATTERN };
	if (isMark(bracket, '{'))
		return isMark(last, '{,') ? { options: columnsOf(told(lead, inside, held)), must: true } : null;
	if (isMark(last, ':|'))
		return {
			options: listed(
				held.filter(({ kind }) => kind === (isMark(bracket, '(') ? 'node' : 'relationship')),
			),
			must: true,
		};
	// A pattern begins with a node the query has named, or with a new name.
	return isMark(last, '(') ? { options: namedBy(scope) } : null;
}

/** Whether nothing is offered right after `word`, the last of what stands before the caret: in a string or a comment, for a
 *  number or a value's name, and once a name in quotes is closed. */
function quiet({ kind, text, start, end }: Word, before: string): boolean {
	const said = before.slice(start, end);
	const closed = said.length > 1 && said.at(-1) === said[0];
	switch (kind) {
		case 'comment':
			return !said.startsWith('/*') || !said.endsWith('*/');
		case 'string':
			return !closed;
		case 'name':
			return closed;
		case 'parameter':
			return true;
		case 'word':
			return /^\d/.test(text);
		case 'mark':
			return text === '$';
	}
}

/** `options` that begin with `said`, then the dataset's own names one of whose words does; the one that is `said` itself
 *  before the longer ones, and none where nothing else is left to offer. */
function matching(options: readonly Suggestion[], said: string): Suggestion[] {
	if (said === '') return [...options];
	const rank = ({ text, kind }: Suggestion): number => {
		const name = text.replace(/^["`]|["`]$/g, '').toLowerCase();
		if (name === said) return 0;
		if (name.startsWith(said)) return 1;
		const parts = kind === 'word' || kind === 'function' ? [] : name.split(/[^\p{L}\p{N}]+/u);
		return parts.some((part) => part.startsWith(said)) ? 2 : 3;
	};
	const ranked = [0, 1, 2].map((at) => options.filter((option) => rank(option) === at));
	return ranked[1]!.length + ranked[2]!.length === 0 ? [] : ranked.flat();
}

/** What may be written at `at` in `text`, a statement of `language` that may name `held`; null where nothing is offered.
 *  `asked`: the person asked for it, where nothing need be typed first. */
export function suggestedAt(
	text: string,
	at: number,
	language: Language,
	held: readonly Nameable[],
	asked: boolean,
): Suggested | null {
	const written = text.slice(0, at);
	const before = wordsOf(written, language);
	const touched = before.at(-1)?.end === at ? before.at(-1) : undefined;
	if (touched !== undefined && quiet(touched, written)) return null;
	const typing = isName(touched) ? touched : undefined;
	const spoken = ({ kind }: Word): boolean => kind !== 'comment';
	const lead = (typing === undefined ? before : before.slice(0, -1)).filter(spoken);
	const words = [...lead, ...wordsOf(text.slice(at), language).filter(spoken)];
	const scope = scopeOf(words, lead.length, language, held);
	const from = typing?.start ?? at;
	const said = text.slice(from, at).replace(/^["`]/, '').toLowerCase();

	const offer = ((): Offer | null => {
		const last = lead.at(-1);
		const next = [
			...restOf(last, language === 'sql' ? SQL_WORDS : CYPHER_WORDS),
			...beginningsAt(lead, language),
		];
		if (next.length > 0) return { options: next };
		if (isMark(last, '.')) {
			const owner = lead.at(-2);
			const of = isName(owner) ? scope.get(folded(owner, language))?.of : undefined;
			return of === undefined ? null : { options: columnsOf(of), must: true };
		}
		// A name is given here, and nothing the dataset holds is it.
		if (isKeyword(last, 'AS')) return null;
		return language === 'sql' ? inSql(lead, scope, held) : inCypher(lead, scope, held);
	})();
	if (offer === null || (!asked && said.length < (offer.must ? 0 : (offer.least ?? 1))))
		return null;
	const options = matching(offer.options, said);
	return options.length === 0 ? null : { from, options };
}
