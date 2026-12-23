import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { GraphDeclSchema } from '@workbench/explorer-api/descriptor';
import { drawnLabels, labelTypes, questionsOf } from './graph-questions.ts';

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
			passage: { document: 'volume', text: 'text' },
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
			description: 'we`nt',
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

describe('the questions a graph’s console offers', () => {
	it('are asked in the graph’s own names, each quoted where it is not a plain word, whichever way it relates', () => {
		expect(drawnLabels(HARBOUR)).toEqual(['Person', 'Ort']);
		// A person's row says its own type, a place's does not.
		expect(labelTypes(HARBOUR)).toEqual(['Ort']);
		expect(questionsOf(HARBOUR).map(({ label, query }) => [label, query])).toEqual([
			[
				'Where is each Person found?',
				'MATCH (a:Person)<-[:NAMES]-(p:Letter)\nRETURN a.`full name`, p.volume LIMIT 25',
			],
			[
				'Which Person nodes are found together?',
				'MATCH (a:Person)<-[:NAMES]-(p:Letter)-[:NAMES]->(b:Person)\nWHERE a.no < b.no\nRETURN a.`full name`, b.`full name`, count(p.letter) AS shared ORDER BY shared DESC LIMIT 15',
			],
			[
				'Person sailed to Ort',
				// No query can read `called.as`, so a place is named by its key.
				'MATCH (a:Person)-[r:SAILED_TO]->(b:Ort)\nRETURN a.`full name`, r.`we``nt`, b.no LIMIT 25',
			],
			[
				'What kinds of Person are there?',
				"MATCH (a:Person)\nRETURN a.`it's`, count(a.no) AS n ORDER BY n DESC LIMIT 10",
			],
			[
				'Find Person by a word',
				"MATCH (a:Person)\nWHERE toLower(a.`full name`) CONTAINS 'word'\nRETURN a.`full name`, a.`it's` LIMIT 20",
			],
		]);
	});

	it('ask how nodes are related where the relationship’s own name says no more than that they are', () => {
		const [person, place] = HARBOUR.nodes;
		const [sailed] = HARBOUR.relationships;
		const related = { ...sailed!, type: 'RELATED_TO' };
		const graph = {
			nodes: [person!, place!],
			relationships: [related, { ...related, target: 'Person', description: null }],
		};

		expect(
			questionsOf(graph)
				.slice(0, 2)
				.map(({ label, desc }) => [label, desc]),
		).toEqual([
			['How are Person and Ort nodes related?', 'Each relationship, with what it says.'],
			['How are Person nodes related?', 'Each relationship.'],
		]);
	});

	it('are none where no graph is described', () => {
		expect([questionsOf(null), drawnLabels(null), labelTypes(null)]).toEqual([[], [], []]);
	});
});
