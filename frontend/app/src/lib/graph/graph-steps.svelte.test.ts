import { describe, expect, it, vi } from 'vitest';
import type { FoundPaths, GraphPart, Grown } from '#lib/api/graph.api.ts';
import type { Place } from './graph-parts.ts';
import { GraphSteps, NO_GRAPH, type GraphReads } from './graph-steps.svelte.ts';

const partOf = (
	ids: readonly string[],
	links: readonly (readonly [string, string])[],
): GraphPart => ({
	nodes: {
		length: ids.length,
		id: [...ids],
		name: [...ids],
		type: ids.map(() => ''),
		mentions: new Float64Array(ids.length),
		videos: new Float64Array(ids.length),
	},
	edges: {
		length: links.length,
		source: links.map(([a]) => a),
		target: links.map(([, b]) => b),
		type: links.map(() => ''),
		weight: new Float64Array(links.length).fill(1),
		description: links.map(() => ''),
	},
});
const base = partOf(
	['a', 'b', 'c'],
	[
		['a', 'b'],
		['b', 'c'],
	],
);
const grown: Grown = {
	part: partOf(
		['d', 'e'],
		[
			['c', 'd'],
			['c', 'e'],
		],
	),
	more: 7,
};
const found: FoundPaths = {
	from: 'a',
	to: 'z',
	part: partOf(['a', 'z'], [['a', 'z']]),
	routes: [['a', 'z']],
	total: 1,
	steps: 1,
	mostSteps: 6,
	cut: null,
};

function opened(reads: Partial<GraphReads> = {}): GraphSteps {
	const steps = new GraphSteps({
		// Each read is another answer, however alike.
		neighbours: async () => structuredClone(grown),
		paths: async () => found,
		...reads,
	});
	steps.open(base);
	return steps;
}
const placesOf = (steps: GraphSteps): Record<string, Place> =>
	Object.fromEntries(
		steps.shown.nodes.id.map((id, i) => [id, [steps.laid.x[i]!, steps.laid.y[i]!]]),
	);
const by = ([x, y]: Place, right: number, down = 0): Place => [
	Math.fround(x + right),
	Math.fround(y + down),
];
/** How far apart two nodes stand; an expansion's stand within 300 of the node they grew out of. */
const apart = (a: Place | undefined, b: Place | undefined): number =>
	Math.hypot(a![0] - b![0], a![1] - b![1]);
const AROUND = 300;

describe('the steps on a graph drawn', () => {
	it('undo and do again an expansion, every node where it was each time, and a new step ends what could be done again', async () => {
		const beside: Grown = { part: partOf(['f'], [['b', 'f']]), more: 0 };
		const steps = opened({ neighbours: async (id) => (id === 'c' ? grown : beside) });
		const before = placesOf(steps);
		await steps.toggle('c');
		const after = placesOf(steps);
		expect(Object.keys(after)).toEqual(['a', 'b', 'c', 'd', 'e']);
		expect(after).toMatchObject(before);
		expect(steps.said).toEqual({ kind: 'expanded', id: 'c', added: ['d', 'e'], more: 7 });

		steps.undo();
		expect(placesOf(steps)).toEqual(before);
		steps.redo();
		expect(placesOf(steps)).toEqual(after);

		await steps.toggle('b');
		expect(placesOf(steps)).toMatchObject(after);
		steps.undo();

		steps.undo();
		steps.narrow('a');
		expect(steps.shown.nodes.id).toEqual(['a', 'b']);
		expect(steps.canRedo).toBe(false);
	});

	it('stand a node where the reader moves it, with what hangs on it alone, and one undo takes a move back whole', async () => {
		let answer: (grown: Grown) => void = () => {};
		const steps = opened({ neighbours: () => new Promise((resolve) => (answer = resolve)) });
		const before = placesOf(steps);
		// A read under way when a node is moved is still of use.
		const asked = steps.toggle('c');
		steps.move('c', [300, -200]);
		answer(grown);
		await asked;
		expect(placesOf(steps)).toMatchObject({ ...before, c: by(before.c!, 300, -200) });

		const after = placesOf(steps);
		steps.move('c', [100, 0]);
		// A key held moves it on, in the same step.
		steps.move('c', [100, 0], true);
		const [c, d, e] = [after.c!, after.d!, after.e!].map((at) => by(by(at, 100), 100));
		expect(placesOf(steps)).toEqual({ ...after, c, d, e });
		steps.undo();
		expect(placesOf(steps)).toEqual(after);
	});

	it('grow a node where it stands now, wherever it was grown before', async () => {
		const steps = opened();
		await steps.toggle('c');
		const there = placesOf(steps);
		steps.collapse('c');
		steps.move('c', [900, 0]);
		await steps.toggle('c');
		const { c, d, e } = placesOf(steps);
		for (const at of [d, e]) expect(apart(at, c)).toBeLessThan(AROUND);

		for (let i = 0; i < 3; i++) steps.undo();
		expect(placesOf(steps)).toEqual(there);
	});

	it('take along with a node what hangs on it in the whole graph, whatever a narrowing hides', () => {
		const steps = opened();
		// A row of four, and two joined to each other alone, which can be parted.
		steps.open(
			partOf(
				['a', 'b', 'c', 'd', 'x', 'y'],
				[
					['a', 'b'],
					['b', 'c'],
					['c', 'd'],
					['x', 'y'],
				],
			),
		);
		const { a, b, x, ...rest } = placesOf(steps);
		steps.narrow('b');
		steps.move('b', [300, 0]);
		steps.move('x', [0, 90]);
		steps.narrow(null);
		// What relates to another node too stays with it.
		expect(placesOf(steps)).toEqual({ ...rest, a: by(a!, 300), b: by(b!, 300), x });

		steps.narrow('c');
		expect(steps.has('a')).toBe(false);
		steps.move('b', [0, 200]);
		steps.move('x', [0, 90]);
		steps.narrow(null);
		steps.move('x', [0, 90]);
		expect(placesOf(steps)).toEqual({
			...rest,
			a: by(a!, 300, 200),
			b: by(b!, 300, 200),
			x: by(x!, 0, 90),
		});
	});

	it('grow a node anew once it was collapsed, whatever the reader had made of what that took away', async () => {
		const steps = opened();
		await steps.toggle('c');
		steps.move('d', [2000, 0]);
		steps.narrow('d');
		steps.collapse('c');
		// What it was narrowed to is gone: it is whole again.
		expect([steps.only, steps.shown.nodes.id]).toEqual([null, ['a', 'b', 'c']]);

		await steps.toggle('c');
		const { c, d } = placesOf(steps);
		expect(apart(d, c)).toBeLessThan(AROUND);
	});

	it('lay the graph out for a canvas of another shape as a step, which undone leaves all as it stood', async () => {
		const ids = Array.from({ length: 30 }, (_, i) => `n${i}`);
		const steps = opened();
		let shape = 3;
		steps.measure = () => shape;
		steps.open(
			partOf(
				['c', ...ids],
				ids.map((id, i) => [id, ids[i - 1] ?? 'c'] as const),
			),
		);
		const wide = placesOf(steps);
		await steps.toggle('c');
		steps.undo();
		expect(steps.fitAsked()).toBe(false);
		shape = 0.4;
		expect(steps.fitAsked()).toBe(true);
		expect(apart(placesOf(steps).c, wide.c)).toBeGreaterThan(AROUND);
		// What was undone before stood by the places the graph has no more.
		expect(steps.canRedo).toBe(false);

		steps.undo();
		expect(placesOf(steps)).toEqual(wide);
		// It stands for the old shape again.
		expect(steps.fitAsked()).toBe(true);
	});

	it('asks for the neighbours past every node drawn, those a focus hides among them', async () => {
		const neighbours = vi.fn(async () => grown);
		const steps = opened({ neighbours });
		steps.narrow('a');
		await steps.toggle('b');

		expect(neighbours).toHaveBeenCalledExactlyOnceWith('b', ['a', 'b', 'c'], 100);
	});

	it('drop an answer that comes once another graph is laid out, and say one that failed', async () => {
		let answer: (grown: Grown) => void = () => {};
		const steps = opened({ neighbours: () => new Promise((resolve) => (answer = resolve)) });
		const asked = steps.toggle('c');
		steps.lay(partOf(['c'], []));
		answer(grown);
		await asked;
		expect(steps.shown.nodes.id).toEqual(['c']);

		const refused = new Error('no');
		const failing = opened({ neighbours: () => Promise.reject(refused) });
		await failing.toggle('c');
		expect(failing.said).toMatchObject({ kind: 'failed', error: refused });
		expect(failing.growing.size).toBe(0);
	});

	it('find a path to a node not drawn yet, draw it and follow it, until it is closed', async () => {
		const steps = opened();
		steps.startPath('a');
		// A path has two ends.
		expect(await steps.pathTo('a')).toBe(false);
		expect(steps.pathFrom).toBe('a');

		expect(await steps.pathTo('z')).toBe(true);
		expect(steps.route).toEqual(['a', 'z']);
		expect(steps.has('z')).toBe(true);
		steps.closePaths();
		expect(steps.has('z')).toBe(false);
		steps.undo();
		expect(steps.route).toEqual(['a', 'z']);
	});

	it('hold the types of the nodes in the order they were met, whatever is drawn after', async () => {
		const typed = (part: GraphPart, type: string[]): GraphPart => ({
			...part,
			nodes: { ...part.nodes, type },
		});
		const steps = opened({
			neighbours: async () => ({ ...grown, part: typed(grown.part, ['Lots', 'Bark']) }),
		});
		// Those the description states come first, though none is drawn, and stay as the first graph is laid out.
		steps.open(NO_GRAPH, ['Skepp']);
		steps.lay(typed(base, ['Ort', 'Styrman', 'Styrman']));
		await steps.toggle('c');
		steps.undo();
		steps.lay(typed(partOf(['x', 'y'], []), ['Ahl', 'Bark']));

		expect(steps.types).toEqual(['Skepp', 'Styrman', 'Ort', 'Bark', 'Lots', 'Ahl']);
	});
});
