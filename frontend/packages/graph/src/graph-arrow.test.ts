import { tableFromArrays } from 'apache-arrow';
import { Rows } from '@workbench/arrow/rows';
import { expect, it } from 'vitest';
import { edgesOf, nodesOf } from './graph-arrow.ts';
import { weightOf } from './graph-parts.ts';

it('reads a graph off tables that hold no more than its ids', () => {
	const nodes = nodesOf(new Rows(tableFromArrays({ id: ['a', 'b'], rows: [3, 4] })), 'rows');
	const edges = edgesOf(new Rows(tableFromArrays({ source: ['a'], target: ['b'] })));

	expect(nodes).toMatchObject({ length: 2, id: ['a', 'b'], type: ['', ''] });
	expect(Array.from(nodes.weight!)).toEqual([3, 4]);
	// A relationship stands for itself where no column says for how many.
	expect([edges.length, weightOf(edges, 0)]).toEqual([1, 1]);
});
