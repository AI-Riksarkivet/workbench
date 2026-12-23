import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { GraphDeclSchema } from '@workbench/explorer-api/descriptor';
import type { Language } from '#lib/api/query.api.ts';
import { suggestedAt } from './completions.ts';
import { awaited, columnPut, nameables, type Askable } from './scope.ts';

const column = (name: string, arrow_type: string) => ({ name, arrow_type });
/** People, where each stands, and who sailed where: what a value is compared with says what it is. */
const HARBOUR: Askable = {
	tables: [
		{
			name: 'people',
			row_count: 3,
			columns: [column('no', 'int64'), column('full name', 'string'), column('paid', 'bool')],
		},
		{
			name: 'places',
			row_count: 2,
			columns: [column('no', 'int64'), column('called', 'string'), column('north', 'double')],
		},
		{ name: 'voyages', row_count: 5, columns: [column('who', 'int64'), column('where', 'int64')] },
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
				target_key: 'where',
			},
		],
	}),
};

const waited = (language: Language, text: string) =>
	awaited(text, language, nameables(language, HARBOUR)).map(({ name, type, node }) =>
		node === null ? [name, type] : [name, type, node],
	);

describe('the columns a query may name', () => {
	it('of a type that joins several pairs are the two keys of each and what all its tables hold alike; any other says why it is not read, and is not offered', () => {
		const table = (name: string, columns: Record<string, string>) => ({
			name,
			row_count: 2,
			columns: Object.entries(columns).map(([called, type]) => column(called, type)),
		});
		const pair = (type: string, of: string, target_key: string) => ({
			...HARBOUR.graph!.relationships[0]!,
			type,
			table: of,
			target_key,
		});
		const held = nameables('cypher', {
			tables: [
				table('visits', {
					who: 'int64',
					where: 'int64',
					went: 'string',
					ferry: 'string',
					fare: 'int64',
					'pa`id': 'bool',
				}),
				// `where` is a key of the other table's, and none of this one's.
				table('boardings', {
					who: 'int64',
					ship: 'int64',
					where: 'int64',
					went: 'string',
					fare: 'double',
				}),
			],
			graph: {
				nodes: HARBOUR.graph!.nodes,
				// One type: the engine tells none from another by its case.
				relationships: [pair('VISITS', 'visits', 'where'), pair('visits', 'boardings', 'ship')],
			},
		});
		const text = 'MATCH (a)-[r:VISITS]->(b) RETURN r.';

		expect(
			held.flatMap(({ properties }) =>
				properties.flatMap(({ written, unread }) =>
					unread === null ? [] : [`${written} ${unread}`],
				),
			),
		).toEqual([
			'ferry is held by only some of VISITS’ tables',
			'fare is of another type in some of VISITS’ tables',
			'`pa``id` has a backtick in its name, which a query does not read',
			'where is held by only some of visits’ tables',
			'fare is of another type in some of visits’ tables',
		]);
		expect(
			suggestedAt(text, text.length, 'cypher', held, false)?.options.map((each) => each.text),
		).toEqual(['who', 'where', 'went', 'ship']);
	});

	it.each([
		['the query calls a node of its type', 'MATCH (a)-[r]->(b:Ort) RETURN a.no, ^', 'b.called'],
		['the query calls nothing of its type', 'MATCH (a:Person) RETURN ^', 'called'],
		['a dot stands before it', 'MATCH (b:Ort) RETURN b.^', 'called'],
		['a pattern tells a node apart by it', 'MATCH (b:Ort {^}) RETURN b', 'called'],
		['a pattern asks for its value', 'MATCH (b:Ort)-->(a {no: ^', 'b.called'],
		[
			'a WITH gives one of two on',
			'MATCH (a:Ort)-->(b:Ort) WITH b, count(a) AS n RETURN ^',
			'b.called',
		],
		[
			'the part before calls another so',
			'MATCH (a:Ort) RETURN a.no AS no UNION ALL MATCH (b:Ort) RETURN ^',
			'b.called',
		],
	])(
		'are put in a query of Cypher as it reads them there, a place’s name where %s',
		(_where, text, put) => {
			const held = nameables('cypher', HARBOUR);
			const place = held.find(({ name }) => name === 'Ort')!;

			expect(columnPut('called', place, text.replace('^', ''), text.indexOf('^'), held)).toBe(put);
		},
	);
});

describe('the $names a statement waits for values of', () => {
	it('are what they are compared with, a node’s name told from any other text, in the order they stand', () => {
		expect(
			waited(
				'cypher',
				'MATCH (a:Person {`full name`: $who})-[r:SAILED_TO]->(b:Ort)\nWHERE r.who > $least AND $port = b.called AND b.north <> $north\nRETURN a SKIP $from LIMIT $most',
			),
		).toEqual([
			['who', 'text', 'Person'],
			['least', 'integer'],
			['port', 'text', 'Ort'],
			['north', 'number'],
			['from', 'integer'],
			['most', 'integer'],
		]);
		// One name may be of another type in each part of a statement.
		expect(
			waited(
				'cypher',
				'MATCH (a:Person) WHERE a.`full name` = $who RETURN a.no AS no UNION MATCH (a:Ort) WHERE a.called = $port RETURN a.no AS no',
			),
		).toEqual([
			['who', 'text', 'Person'],
			['port', 'text', 'Ort'],
		]);
		expect(
			waited(
				'sql',
				'SELECT * FROM people AS p JOIN places USING (no) WHERE p.paid = $paid AND "full name" = $name AND north >= $north LIMIT $most',
			),
		).toEqual([
			['paid', 'boolean'],
			['name', 'text'],
			['north', 'number'],
			['most', 'integer'],
		]);
	});

	it('are text where the statement says nothing of them, and one whatever its case', () => {
		expect(waited('cypher', 'MATCH (a:Person) RETURN toLower($word), $Word, $other')).toEqual([
			['word', 'text'],
			['other', 'text'],
		]);
	});

	it.each([
		// A string that closes on its own doubled quote, a quoted name, both kinds of comment and one nested in another.
		['sql', `SELECT 'it''s $a', "$b" -- $c\n/* $d /* $e */ $f */ FROM t WHERE x = $g`, ['g']],
		['sql', 'SELECT $$ $a $$, $tag$ $b $$ $c $tag$, $d', ['d']],
		// Cypher has no escape: the string ends at the backslash's quote, and what follows is the statement's.
		['cypher', String.raw`RETURN 'it\' + $a, "$b", ` + '`$c`', ['a']],
		['cypher', 'MATCH (a) // $a\nWHERE a.n = $önskat /* $b */ RETURN a', ['önskat']],
		// A vowel sign is of the name; an accent that stands apart from its letter ends it (lance-csr 0.20.0).
		['cypher', 'RETURN $नाम, $o\u0308nskat', ['नाम', 'o']],
		['sql', 'SELECT $नाम, $o\u0308nskat', ['नाम', 'o']],
		['cypher', "RETURN 'left open $a", []],
	] as const)(
		'are none of what stands in a string, a quoted name or a comment, in %s: %s',
		(language, text, names) => {
			expect(waited(language, text).map(([name]) => name)).toEqual(names);
		},
	);
});
