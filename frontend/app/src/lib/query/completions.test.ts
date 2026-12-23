import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { GraphDeclSchema } from '@workbench/explorer-api/descriptor';
import type { Language } from '#lib/api/query.api.ts';
import { suggestedAt } from './completions.ts';
import { nameables, type Askable } from './scope.ts';

const table = (name: string, row_count: number, columns: Record<string, string>) => ({
	name,
	row_count,
	columns: Object.entries(columns).map(([column, arrow_type]) => ({
		name: column,
		arrow_type,
		is_blob: arrow_type === 'blob',
	})),
});

/** A harbour's people and places, and the voyages between them; two of its columns no query can read. */
const HARBOUR: Askable = {
	tables: [
		table('people', 3, { no: 'int64', 'full name': 'string', portrait: 'blob', 'b.orn': 'string' }),
		table('places', 2, { no: 'int64', called: 'string' }),
		table('voyages', 5, { who: 'int64', to_where: 'int64', went: 'string' }),
	],
	graph: v.parse(GraphDeclSchema, {
		nodes: [
			{ label: 'Person', table: 'people', key: 'no', name: 'full name' },
			{ label: 'Ort', table: 'places', key: 'no', name: 'called' },
		],
		relationships: [
			{
				type: 'SAILED_TO',
				table: 'voyages',
				source: 'Person',
				target: 'Ort',
				source_key: 'who',
				target_key: 'to_where',
			},
		],
	}),
};

/** What is offered where `^` stands in `text`, as each is written; null where no list opens. */
function offered(language: Language, text: string, asked = false): string[] | null {
	const at = text.indexOf('^');
	const found = suggestedAt(
		text.replace('^', ''),
		at,
		language,
		nameables(language, HARBOUR),
		asked,
	);
	return found?.options.map((option) => option.text) ?? null;
}

it.each([
	['sql', ['SELECT', 'WITH']],
	['cypher', ['MATCH', 'UNWIND', 'WITH', 'RETURN']],
] as const)(
	'where nothing is written a query of %s is offered the words it may begin with, and nothing else',
	(language, words) => {
		expect(offered(language, '^', true)).toEqual(words);
		expect(offered(language, `/* its first */ ${words[0].slice(0, 1).toLowerCase()}^`)).toEqual([
			words[0],
		]);
	},
);

describe('what a query of SQL is offered', () => {
	it.each([
		['the tables, where one must follow', 'SELECT no FROM ^', ['people', 'places', 'voyages']],
		['after a comma between tables too', 'SELECT * FROM people, pl^', ['places']],
		[
			'and the statement’s own, those of its WITH',
			'WITH pairs AS (SELECT 1) SELECT * FROM pa^',
			['pairs'],
		],
		[
			'a table’s columns by its alias, a name quoted where SQL needs it, and none that holds media',
			'SELECT p.^ FROM people AS p',
			['no', '"full name"', '"b.orn"'],
		],
		['a column by any of its words', 'SELECT "na^ FROM people', ['"full name"']],
		[
			'the columns of the tables the statement reads',
			'SELECT w^ FROM voyages',
			['who', 'went', 'WHERE', 'WHEN', 'WITH', 'to_where'],
		],
		['what goes with a word that is half of two', 'SELECT 1 FROM people ORDER ^', null],
		['what goes with a word that is half of two', 'SELECT 1 FROM people ORDER b^', ['BY']],
		['nothing where a name is being given', 'SELECT count(*) AS n^', null],
		['nor for one letter after a table, which is its alias', 'SELECT 1 FROM people w^', null],
		['but its words for two', 'SELECT 1 FROM people wh^', ['WHERE']],
		['nothing in a string', "SELECT 1 FROM people WHERE no = 'pe^", null],
		['nor in a comment', 'SELECT 1 -- pe^', null],
		['nor for a number', 'SELECT 1 FROM people LIMIT 1^', null],
		['nor of a name that stands for nothing', 'SELECT x.^ FROM people', null],
	])('%s: %s', (_what, text, names) => {
		expect(offered('sql', text)).toEqual(names);
	});

	it('is the name typed itself before a longer one, and no list once nothing else is left', () => {
		expect(offered('sql', 'SELECT 1 FROM people AS p JOIN places AS pl ON p^')?.[0]).toBe('p');
		expect(offered('sql', 'SELECT called^ FROM places')).toBeNull();
	});

	it('is everything when it is asked for, its columns first', () => {
		expect(offered('sql', 'SELECT ^ FROM places')).toBeNull();

		const all = offered('sql', 'SELECT ^ FROM places', true);

		expect(all?.slice(0, 4)).toEqual(['no', 'called', 'places', 'count']);
		expect(all).toEqual(expect.arrayContaining(['DISTINCT', 'GROUP BY']));
	});
});

describe('what a query of Cypher is offered', () => {
	it.each([
		['the node types after a node’s colon', 'MATCH (a:^', ['Person', 'Ort']],
		['the relationships after a relationship’s', 'MATCH (a:Person)-[r:s^', ['SAILED_TO']],
		['and after another’s', 'MATCH (a)-[r:SAILED_TO|^', ['SAILED_TO']],
		[
			'a node’s own columns, none a query cannot read',
			'MATCH (a:Person) RETURN a.^',
			['no', '`full name`'],
		],
		['a relationship’s', 'MATCH (a:Person)-[r:SAILED_TO]->(b) RETURN r.we^', ['went']],
		[
			'those of every type a node may be of',
			'MATCH (a)-[r]->(b) RETURN b.^',
			['no', '`full name`', 'called'],
		],
		['what a node is told apart by, in its braces', 'MATCH (a:Ort {^', ['no', 'called']],
		['nothing for the value there', 'MATCH (a:Ort {no: ^', null],
		[
			'a node already named, where another may begin',
			'MATCH (port:Ort)<-[:SAILED_TO]-(p^',
			['port'],
		],
		['what may follow a pattern', 'MATCH (a:Person) R^', ['RETURN']],
		[
			'the names the query gives',
			'MATCH (port:Ort) WITH port, 1 AS portion RETURN po^',
			['port', 'portion'],
		],
		['its functions', 'MATCH (a:Person) RETURN col^', ['collect']],
		[
			'what goes with a word that is half of two',
			'MATCH (a:Person) WHERE a.no STARTS w^',
			['WITH'],
		],
		['nothing in a string', 'MATCH (a:Person) WHERE a.no = "Per^', null],
	])('%s: %s', (_what, text, names) => {
		expect(offered('cypher', text)).toEqual(names);
	});
});
