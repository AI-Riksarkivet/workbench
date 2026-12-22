import { describe, expect, it } from 'vitest';
import { layoutGraph, type EdgeColumns, type NodeColumns } from './force-layout.ts';

const nodesOf = (ids: string[], type = (_: string): string => 'PERSON'): NodeColumns => ({
	length: ids.length,
	id: ids,
	type: ids.map(type),
});
const edgesOf = (pairs: [string, string][]): EdgeColumns => ({
	length: pairs.length,
	source: pairs.map(([a]) => a),
	target: pairs.map(([, b]) => b),
});

/** A hub with six leaves, and forty nodes that relate to nothing. */
const LEAVES = ['l0', 'l1', 'l2', 'l3', 'l4', 'l5'];
const ALONE = Array.from({ length: 40 }, (_, i) => `alone${i}`);
const laid = layoutGraph(
	nodesOf([...ALONE, 'hub', ...LEAVES], (id) => (Number(id.at(-1)) % 2 ? 'GEO' : 'PERSON')),
	edgesOf([...LEAVES.map((l): [string, string] => ['hub', l]), ['hub', 'nowhere'], ['l0', 'l1']]),
);
const at = (id: string): number => laid.idToIdx.get(id)!;
const boxOf = (ids: string[]) => {
	const xs = ids.map((id) => laid.x[at(id)]!);
	const ys = ids.map((id) => laid.y[at(id)]!);
	return {
		left: Math.min(...xs),
		right: Math.max(...xs),
		top: Math.min(...ys),
		bottom: Math.max(...ys),
	};
};

describe('a graph laid out', () => {
	it('puts the nodes that relate to nothing under the connected ones, in a block no wider and lower than them', () => {
		const core = boxOf(['hub', ...LEAVES]);
		const alone = boxOf(ALONE);

		// The canvas's y grows downward: every one of them is below, and none beside or around.
		expect(alone.top).toBeGreaterThan(core.bottom);
		expect(alone.left).toBeGreaterThanOrEqual(core.left - 1);
		expect(alone.right).toBeLessThanOrEqual(core.right + 1);
		const places = new Set(ALONE.map((id) => `${laid.x[at(id)]},${laid.y[at(id)]}`));
		expect(places.size).toBe(ALONE.length);
	});

	it('sizes a node by how many it relates to, one that relates to nothing the smallest', () => {
		const size = (id: string): number => laid.size[at(id)]!;

		expect(laid.degree[at('hub')]).toBe(6);
		expect(size('hub')).toBeGreaterThan(size('l0'));
		expect(size('l0')).toBeGreaterThan(size('l5'));
		expect(size('l5')).toBeGreaterThan(size('alone0'));
	});

	it('draws the edges whose two ends are here, each knowing its row in the answer', () => {
		expect(laid.edges.length / 2).toBe(7);
		// The seventh row of the answer names no node of it, so the eighth is the seventh drawn.
		expect([...laid.edgeRow]).toEqual([0, 1, 2, 3, 4, 5, 7]);
	});

	it('takes the shape of the canvas it is laid out for, tall or wide', () => {
		// A web of sixty nodes, each joined to three before it.
		const ids = Array.from({ length: 60 }, (_, i) => `n${i}`);
		const web = edgesOf(
			ids.flatMap((id, i) =>
				[1, 7, 13].flatMap((back): [string, string][] => (i >= back ? [[id, `n${i - back}`]] : [])),
			),
		);
		const shapeAt = (aspect: number): number => {
			const { x, y } = layoutGraph(nodesOf(ids), web, aspect);
			return (Math.max(...x) - Math.min(...x)) / (Math.max(...y) - Math.min(...y));
		};

		expect(shapeAt(2)).toBeCloseTo(2, 1);
		expect(shapeAt(0.6)).toBeCloseTo(0.6, 1);
	});

	it('lays the same graph out the same way every time', () => {
		const pairs: [string, string][] = [
			['a', 'b'],
			['b', 'c'],
			['c', 'a'],
		];
		const once = layoutGraph(nodesOf(['a', 'b', 'c']), edgesOf(pairs));
		const again = layoutGraph(nodesOf(['a', 'b', 'c']), edgesOf(pairs));
		expect([...once.x, ...once.y]).toEqual([...again.x, ...again.y]);
	});
});
