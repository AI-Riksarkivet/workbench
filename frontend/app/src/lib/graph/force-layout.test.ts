import { describe, expect, it } from 'vitest';
import { layoutAround, layoutGraph, type EdgeColumns, type NodeColumns } from './force-layout.ts';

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

	it('joins two nodes once however many edges run between them, either way, and draws every one', () => {
		const ids = ['a', 'b', 'c'];
		const once = layoutGraph(
			nodesOf(ids),
			edgesOf([
				['a', 'b'],
				['b', 'c'],
			]),
		);
		const often = layoutGraph(
			nodesOf(ids),
			edgesOf([
				['a', 'b'],
				['b', 'a'],
				['a', 'b'],
				['b', 'c'],
			]),
		);

		expect([...often.degree]).toEqual([1, 2, 1]);
		expect([often.x, often.y, often.size]).toEqual([once.x, once.y, once.size]);
		expect([...often.edgeRow]).toEqual([0, 1, 2, 3]);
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

	it('stands what belongs together apart from the rest, though most nodes relate to another group too', () => {
		// Eight groups of twelve, each around its hub; every node is joined to its own and to another group's.
		const groupOf = (i: number): number => i % 8;
		const ids = Array.from({ length: 96 }, (_, i) => `n${i}`);
		const pairs = ids.flatMap((id, i) =>
			[groupOf(i), (i + 8) % 96, (i + 1 + (Math.floor(i / 8) % 7)) % 8]
				.filter((j) => j !== i)
				.map((j): [string, string] => [id, `n${j}`]),
		);
		const { x, y } = layoutGraph(nodesOf(ids), edgesOf(pairs));
		const beside = ids.flatMap((_, i) => {
			const from = (j: number): number => Math.hypot(x[j]! - x[i]!, y[j]! - y[i]!);
			const others = ids.map((_, j) => j).filter((j) => j !== i);
			return others
				.toSorted((a, b) => from(a) - from(b))
				.slice(0, 5)
				.map((j) => groupOf(i) === groupOf(j));
		});

		expect(beside.filter(Boolean).length / beside.length).toBeGreaterThan(0.9);
	});

	it('unfolds a lattice, so that few of its links cross', () => {
		// Ten nodes by ten, each joined to the one beside it and the one below. Settled from anywhere but near its shape,
		// it stays folded over itself, some fifty of its links crossed.
		const ids = Array.from({ length: 100 }, (_, i) => `n${i}`);
		const pairs = ids.flatMap((id, i): [string, string][] => [
			...(i % 10 < 9 ? [[id, `n${i + 1}`] as [string, string]] : []),
			...(i < 90 ? [[id, `n${i + 10}`] as [string, string]] : []),
		]);
		const { x, y, edges } = layoutGraph(nodesOf(ids), edgesOf(pairs));
		/** Which side of the line from `a` to `b` the node `c` is on. */
		const side = (a: number, b: number, c: number): number =>
			Math.sign((x[b]! - x[a]!) * (y[c]! - y[a]!) - (y[b]! - y[a]!) * (x[c]! - x[a]!));
		const lines = Array.from(
			{ length: edges.length / 2 },
			(_, e) => [edges[e * 2]!, edges[e * 2 + 1]!] as const,
		);
		const crossed = lines.flatMap(([a, b], e) =>
			lines
				.slice(e + 1)
				.filter(
					([c, d]) =>
						new Set([a, b, c, d]).size === 4 &&
						side(a, b, c) !== side(a, b, d) &&
						side(c, d, a) !== side(c, d, b),
				),
		);

		expect(crossed.length).toBeLessThan(15);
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

describe('a graph grown in place', () => {
	it('keeps every node it had where it was, and puts the new ones apart, about the node they grow out of', () => {
		const held = new Map(
			laid.x.reduce<[string, readonly [number, number]][]>((all, x, i) => {
				const id = [...laid.idToIdx.keys()][i]!;
				return [...all, [id, [x, laid.y[i]!]]];
			}, []),
		);
		const added = Array.from({ length: 12 }, (_, i) => `new${i}`);
		const ids = [...held.keys(), ...added];
		const next = layoutAround(
			nodesOf(ids),
			edgesOf([
				...LEAVES.map((l): [string, string] => ['hub', l]),
				...added.map((id): [string, string] => ['l2', id]),
			]),
			held,
		);
		const place = (id: string): [number, number] => {
			const i = next.idToIdx.get(id)!;
			return [next.x[i]!, next.y[i]!];
		};
		const between = (a: string, b: string): number =>
			Math.hypot(place(a)[0] - place(b)[0], place(a)[1] - place(b)[1]);

		for (const [id, at] of held) expect(place(id)).toEqual(at);
		const all = [...LEAVES, 'hub', ...added];
		for (const id of added) {
			// Beside another node, never on it: the smallest is twelve wide.
			for (const other of all) if (other !== id) expect(between(id, other)).toBeGreaterThan(12);
			expect(between(id, 'l2')).toBeLessThan(400);
			expect([next.from!.x, next.from!.y].map((at) => at[next.idToIdx.get(id)!])).toEqual(
				place('l2'),
			);
		}
	});
});
