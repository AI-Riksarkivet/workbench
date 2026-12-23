import * as v from 'valibot';
import { expect, it } from 'vitest';
import { GraphDeclSchema } from '@workbench/explorer-api/descriptor';
import { drawnLabels, labelTypes } from './graph-declared.ts';

it('draws every node type but its passages, and gives one whose rows state no type its label for one', () => {
	const graph = v.parse(GraphDeclSchema, {
		nodes: [
			{ label: 'Person', table: 'people', key: 'no', type: 'rank' },
			{ label: 'Ort', table: 'places', key: 'no' },
			{ label: 'Letter', table: 'letters', key: 'letter', passage: { document: 'v', text: 't' } },
		],
	});

	expect(drawnLabels(graph)).toEqual(['Person', 'Ort']);
	expect(labelTypes(graph)).toEqual(['Ort']);
	expect([drawnLabels(null), labelTypes(null)]).toEqual([[], []]);
});
