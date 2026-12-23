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
	it('go back from an expansion and forward to it, every node where it was each time, and a new step ends the way forward', async () => {
		const beside: Grown = { part: partOf(['f'], [['b', 'f']]), more: 0 };
		const steps = opened({ neighbours: async (id) => (id === 'c' ? grown : beside) });
		const before = placesOf(steps);
		await steps.toggle('c');
		const after = placesOf(steps);
		expect(Object.keys(after)).toEqual(['a', 'b', 'c', 'd', 'e']);
		expect(after).toMatchObject(before);
		expect(steps.unshown).toEqual([{ name: 'c', more: 7 }]);
		// Narrowed to one node, the graph means to show that one's neighbours alone, and misses those of no other.
		steps.narrow('a');
		expect(steps.unshown).toEqual([]);
		steps.narrow('c');
		expect(steps.unshown).toEqual([{ name: 'c', more: 7 }]);
		steps.back();
		steps.back();

		steps.back();
		expect(placesOf(steps)).toEqual(before);
		steps.forward();
		expect(placesOf(steps)).toEqual(after);

		await steps.toggle('b');
		expect(placesOf(steps)).toMatchObject(after);
		steps.back();

		steps.back();
		steps.narrow('a');
		expect(steps.shown.nodes.id).toEqual(['a', 'b']);
		expect(steps.ahead).toBeNull();
	});

	it('give back with each drawing what stood beside it as it was left: the node selected, the path followed, the type shown alone', async () => {
		const steps = opened({
			paths: async () => ({ ...found, routes: [...found.routes, ['a', 'b']], total: 2 }),
		});
		let selected: string | null = null;
		steps.beside = () => {
			const was = selected;
			return () => (selected = was);
		};
		const select = (id: string): void => {
			steps.selecting(id);
			selected = id;
		};
		const laid = (): unknown => steps.laid;
		const stands = () => [selected, steps.shown.nodes.length, steps.followed, steps.isolated];

		const first = laid();
		select('a');
		expect(steps.behind).toBe('a was selected');
		await steps.toggle('c');
		steps.isolated = 'Ort';
		select('d');
		steps.startPath('d');
		await steps.pathTo('z');
		steps.follow(1);
		// Another graph's selection is made before it is laid out, for its detail to take its room.
		const giveBack = steps.beside();
		selected = 'z';
		steps.lay(partOf(['z'], []), 'the graph around z was drawn', giveBack);
		expect(stands()).toEqual(['z', 1, 0, null]);

		const left = [
			['d', 6, 1, 'Ort'],
			['d', 5, 0, 'Ort'],
			['a', 5, 0, 'Ort'],
			['a', 3, 0, null],
			[null, 3, 0, null],
		];
		for (const as of left) {
			steps.back();
			expect(stands()).toEqual(as);
		}
		for (const as of [...left.slice(0, -1).reverse(), ['z', 1, 0, null]]) {
			steps.forward();
			expect(stands()).toEqual(as);
		}
		// A node selected where it stands draws nothing anew.
		for (let i = 0; i < 5; i++) steps.back();
		const again = laid();
		steps.forward();
		expect(laid()).toBe(again);
		expect(again).not.toBe(first);
	});

	it('stand a node where the reader moves it, with what hangs on it alone, and go back from a move whole', async () => {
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
		steps.back();
		expect(placesOf(steps)).toEqual(after);
	});

	it('stand a node that related to nothing beside those a step joins it to, for as long as one does, and in its row again after', async () => {
		const parts: Record<string, GraphPart> = {
			a: partOf(
				['d'],
				[
					['a', 'd'],
					['d', 'p'],
					['a', 'q'],
				],
			),
			b: partOf(
				['e'],
				[
					['b', 'e'],
					['b', 'p'],
				],
			),
			d: partOf(['f'], [['d', 'f']]),
			e: partOf(['g'], [['e', 'g']]),
		};
		const steps = opened({ neighbours: async (id) => ({ part: parts[id]!, more: 0 }) });
		steps.open(partOf(['a', 'b', 'p', 'q', 'r'], [['a', 'b']]));
		const { p, q, ...still } = placesOf(steps);

		await steps.toggle('a');
		const joined = placesOf(steps);
		expect(joined).toMatchObject(still);
		for (const [node, was, beside] of [
			[joined.p, p, joined.d],
			[joined.q, q, joined.a],
		]) {
			expect(apart(node, beside)).toBeLessThan(AROUND);
			expect(apart(node, was)).toBeGreaterThan(20);
		}
		await steps.toggle('d');
		expect(placesOf(steps)).toMatchObject(joined);

		// What joined them is gone, and another step joins one of them: it stands by that one, and stays.
		await steps.toggle('b');
		steps.collapse('a');
		const elsewhere = placesOf(steps);
		expect(elsewhere).toMatchObject({ ...still, q });
		expect(apart(elsewhere.p, elsewhere.b)).toBeLessThan(AROUND);
		await steps.toggle('e');
		expect(placesOf(steps)).toMatchObject(elsewhere);

		for (let i = 0; i < 4; i++) steps.back();
		expect(placesOf(steps)).toEqual(joined);
		steps.back();
		expect(placesOf(steps)).toEqual({ ...still, p, q });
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

		for (let i = 0; i < 3; i++) steps.back();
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

	it('lay the graph out for a canvas of another shape as a step, gone back from to all as it stood', async () => {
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
		steps.back();
		expect(steps.fitAsked()).toBe(false);
		shape = 0.4;
		expect(steps.fitAsked()).toBe(true);
		expect(apart(placesOf(steps).c, wide.c)).toBeGreaterThan(AROUND);
		// What was gone back from before stood by the places the graph has no more.
		expect(steps.ahead).toBeNull();

		steps.back();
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
		steps.lay(partOf(['c'], []), 'another');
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

		// It is called what the search it was picked in called it.
		expect(await steps.pathTo('z', 'Zinkgruvan')).toBe(true);
		expect(steps.paths?.what).toBe('a to Zinkgruvan');
		expect(steps.route).toEqual(['a', 'z']);
		expect(steps.has('z')).toBe(true);
		steps.closePaths();
		expect(steps.has('z')).toBe(false);
		steps.back();
		expect(steps.route).toEqual(['a', 'z']);
	});

	it('say what each step did, for the way back from it and the way forward to it again', async () => {
		const steps = opened();
		const shape = vi.fn(() => 3);
		steps.measure = shape;
		steps.open(base);
		expect([steps.behind, steps.ahead]).toEqual([null, null]);
		shape.mockReturnValue(0.4);

		const taken: [() => unknown, string][] = [
			[() => steps.fitAsked(), 'the graph was laid out again'],
			[() => steps.toggle('c'), 'the neighbours of c were added'],
			[() => steps.move('d', [10, 0]), 'd was moved'],
			[() => steps.narrow('c'), 'c and its neighbours were shown alone'],
			[() => steps.narrow(null), 'everything was shown again'],
			[() => steps.toggle('c'), 'the neighbours of c were taken away'],
			[
				() => (steps.startPath('a'), steps.pathTo('z', 'z')),
				'the paths from a to z were looked for',
			],
			[() => steps.closePaths(), 'the paths were closed'],
			[
				() => steps.lay(structuredClone(base), 'the graph around b was drawn'),
				'the graph around b was drawn',
			],
		];
		for (const [take, did] of taken) {
			await take();
			expect([steps.behind, steps.ahead]).toEqual([did, null]);
		}
		const all = taken.map(([, did]) => did);
		for (let i = all.length - 1; i >= 0; i--) {
			steps.back();
			expect([steps.behind, steps.ahead]).toEqual([all[i - 1] ?? null, all[i]]);
		}
		for (const [i, did] of all.entries()) {
			steps.forward();
			expect([steps.behind, steps.ahead]).toEqual([did, all[i + 1] ?? null]);
		}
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
		steps.met.list = ['Skepp'];
		steps.open(NO_GRAPH);
		steps.lay(typed(base, ['Ort', 'Styrman', 'Styrman']), 'another');
		await steps.toggle('c');
		steps.back();
		steps.lay(typed(partOf(['x', 'y'], []), ['Ahl', 'Bark']), 'another');

		// Another graph of the same dataset drawn beside it, whose types take their colours in the one order.
		const beside = new GraphSteps(
			{ neighbours: async () => grown, paths: async () => found },
			steps.met,
		);
		beside.open(typed(partOf(['x', 'y'], []), ['Kaj', 'Bark']));

		expect(steps.types).toEqual(['Skepp', 'Styrman', 'Ort', 'Bark', 'Lots', 'Ahl', 'Kaj']);
	});
});
