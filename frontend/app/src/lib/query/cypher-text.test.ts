import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { GraphDeclSchema } from '@workbench/explorer-api/descriptor';
import { questionsOf } from './cypher-text.ts';
import demo from './demo-questions.json';

/** A harbour's people and places, numbered, and the letters people are named in; its columns carry a space, a quote, a
 *  backtick and a dot, as a writer's may. */
const HARBOUR = v.parse(GraphDeclSchema, {
	nodes: [
		{ label: 'Person', table: 'people', key: 'no', name: 'full name', type: "it's" },
		{ label: 'Ort', table: 'places', key: 'no', name: 'called.as' },
		{
			label: 'Letter',
			table: 'letters',
			key: 'letter',
			passage: { document: 'volume', start: 'be`gan', text: 'text' },
		},
	],
	relationships: [
		{
			type: 'SAILED_TO',
			table: 'voyages',
			source: 'Person',
			target: 'Ort',
			source_key: 'who',
			target_key: 'to where',
			description: 'how it went',
		},
		{
			type: 'NAMES',
			table: 'naming',
			source: 'Letter',
			target: 'Person',
			source_key: 'in',
			target_key: 'person',
		},
	],
});

describe('the questions a graph suggests', () => {
	it('are asked in the graph’s own names, each quoted where it is not a plain word, whichever way it relates', () => {
		expect(questionsOf(HARBOUR, []).map(({ title, text }) => [title, text])).toEqual([
			// The panel opens on it: nodes of one type cost little on a graph of any size, and draw what relates them.
			[
				'Which Person nodes are there?',
				"MATCH (a:Person)\nRETURN a, a.`full name`, a.`it's`\nLIMIT 25",
			],
			[
				'Person sailed to Ort',
				// No query can read `called.as`, so a place is named by its key, which the relationship answers.
				'MATCH (a:Person)-[r:SAILED_TO]->(b:Ort)\nRETURN a.`full name`, r\nLIMIT 50',
			],
			[
				'One Person sailed to …',
				'MATCH (a:Person {`full name`: $name})-[r:SAILED_TO]->(b:Ort)\nRETURN r\nLIMIT 50',
			],
			// What is found where, and with what, is read and not drawn: neither names a node.
			[
				'Where is each Person found?',
				'MATCH (a:Person)<-[:NAMES]-(p:Letter)\nRETURN a.`full name`, p.volume, p.text\nLIMIT 50',
			],
			[
				'What is found together with one Person?',
				'MATCH (a:Person {`full name`: $name})<-[:NAMES]-(p:Letter)-[:NAMES]->(b:Person)\nRETURN b.`full name`, count(DISTINCT p) AS shared\nORDER BY shared DESC\nLIMIT 25',
			],
			[
				'What kinds of Person are there?',
				"MATCH (a:Person)\nRETURN a.`it's`, count(a) AS n\nORDER BY n DESC\nLIMIT 25",
			],
			[
				'Find Person by a word',
				"MATCH (a:Person)\nWHERE toLower(a.`full name`) CONTAINS toLower($word)\nRETURN a, a.`full name`, a.`it's`\nLIMIT 25",
			],
			['Which Ort nodes are there?', 'MATCH (a:Ort)\nRETURN a\nLIMIT 25'],
		]);
	});

	it('ask how nodes are related where the relationship’s own name says no more than that they are, and of one either way among nodes of one type', () => {
		const [person, place] = HARBOUR.nodes;
		const [sailed] = HARBOUR.relationships;
		const related = { ...sailed!, type: 'RELATED_TO', description: null };
		const within = { ...related, target: 'Person' };
		const titled = (relationships: (typeof related)[]) =>
			questionsOf({ nodes: [person!, place!], relationships }, [])
				.slice(1, relationships.length + 2)
				.map(({ title }) => title);

		expect(titled([related, within])).toEqual([
			'How are Person and Ort nodes related?',
			'How are Person nodes related?',
			'What is one Person related to?',
		]);
		expect(questionsOf({ nodes: [person!], relationships: [within] }, [])[2]?.text).toBe(
			'MATCH (a:Person {`full name`: $name})-[r:RELATED_TO]-(b:Person)\nRETURN r, b.`full name`\nLIMIT 50',
		);
	});

	it.each([
		['media', { name: 'ticket', arrow_type: 'large_binary', is_blob: true }],
		['a column with a backtick in its name', { name: 'pa`id', arrow_type: 'int64' }],
	])(
		'return the two nodes, and what relates them, of a relationship no query answers whole, as its table holds %s',
		(_what, unread) => {
			const columns = [{ name: 'how it went', arrow_type: 'string' }, unread];
			const [, each, one] = questionsOf(HARBOUR, [{ name: 'voyages', row_count: 3, columns }]);

			expect([each?.text, one?.text]).toEqual([
				'MATCH (a:Person)-[r:SAILED_TO]->(b:Ort)\nRETURN a, a.`full name`, r.`how it went`, b\nLIMIT 50',
				'MATCH (a:Person {`full name`: $name})-[r:SAILED_TO]->(b:Ort)\nRETURN a, r.`how it went`, b\nLIMIT 50',
			]);
		},
	);

	it('of the demo’s graph are the ones the viewer’s suite asks of its data', async () => {
		const { graph } = demo;
		const questions = questionsOf(v.parse(GraphDeclSchema, graph), []).map(({ title, text }) => ({
			title,
			text,
		}));

		await expect(`${JSON.stringify({ graph, questions }, null, '\t')}\n`).toMatchFileSnapshot(
			'demo-questions.json',
		);
	});

	it('are none where no graph is described', () => {
		expect(questionsOf(null, [])).toEqual([]);
	});
});
