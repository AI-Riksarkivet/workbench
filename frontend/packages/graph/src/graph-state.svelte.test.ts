import { describe, expect, it, vi } from 'vitest';
import type { LaidOut } from './force-layout.ts';
import { graphKeys } from './graph-keys.ts';
import type { FoundPaths, GraphPart, Grown, Place } from './graph-parts.ts';
import { GraphState, NO_GRAPH, type GraphSource } from './graph-state.svelte.ts';
import { layoutApart } from './layout-apart.ts';

// Vitest runs no browser's worker: each test says what one answers, and when.
vi.mock('./layout-apart.ts', () => ({ layoutApart: vi.fn() }));

const partOf = (
	ids: readonly string[],
	links: readonly (readonly [string, string])[],
): GraphPart => ({
	nodes: {
		length: ids.length,
		id: [...ids],
		name: [...ids],
		type: ids.map(() => ''),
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
	part: partOf(['a', 'z'], [['a', 'z']]),
	routes: [['a', 'z']],
	total: 1,
	steps: 1,
	mostSteps: 6,
	cut: null,
};

function opened(source: GraphSource = {}): GraphState {
	const steps = new GraphState({
		// Each read is another answer, however alike.
		expand: async () => structuredClone(grown),
		paths: async () => found,
		...source,
	});
	steps.open(base);
	return steps;
}
const placesOf = (steps: GraphState): Record<string, Place> =>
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
		const steps = opened({ expand: async ({ id }) => (id === 'c' ? grown : beside) });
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
		let beside = 'nothing';
		steps.beside = () => {
			const was = beside;
			return () => (beside = was);
		};
		const laid = (): unknown => steps.laid;
		const stands = () => [steps.selected, steps.shown.nodes.length, steps.followed, steps.isolated];

		const first = laid();
		steps.select('a');
		beside = 'its rows';
		expect(steps.behind).toBe('a was selected');
		await steps.toggle('c');
		steps.isolated = 'Ort';
		steps.select('d');
		steps.startPath('d');
		await steps.pathTo('z');
		steps.follow(1);
		// Another graph's selection is made before it is laid out, for its detail to take its room.
		const giveBack = steps.standing();
		steps.selected = 'z';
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
		expect(beside).toBe('nothing');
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
		const steps = opened({ expand: () => new Promise((resolve) => (answer = resolve)) });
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
		const steps = opened({ expand: async ({ id }) => ({ part: parts[id]!, more: 0 }) });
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
		let width = 1200;
		steps.measure = () => ({ width, height: 464 });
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
		width = 160;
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
		const expand = vi.fn(async () => grown);
		const steps = opened({ expand });
		steps.narrow('a');
		await steps.toggle('b');

		expect(expand).toHaveBeenCalledExactlyOnceWith(
			{ id: 'b', shown: ['a', 'b', 'c'], limit: 100 },
			expect.any(AbortSignal),
		);
	});

	it('give up a read the reader has moved on from', async () => {
		const signals: AbortSignal[] = [];
		const steps = opened({
			expand: (_, signal) => {
				signals.push(signal);
				return new Promise(() => {});
			},
		});
		void steps.toggle('c');
		steps.move('a', [10, 0]);
		expect(signals.map((s) => s.aborted)).toEqual([false]);
		void steps.toggle('b');
		expect(signals.map((s) => s.aborted)).toEqual([true, false]);
		steps.narrow('a');
		expect(signals.map((s) => s.aborted)).toEqual([true, true]);
	});

	it('take the answer asked for last, whichever comes first from a source that goes on when it is given up', async () => {
		const grow = new Map<string, (grown: Grown) => void>();
		const find = new Map<string, (found: FoundPaths) => void>();
		const steps = opened({
			expand: ({ id }) => new Promise((resolve) => grow.set(id, resolve)),
			paths: ({ to }) => new Promise((resolve) => find.set(to, resolve)),
		});
		const first = steps.toggle('a');
		const second = steps.toggle('c');
		expect(steps.growing).toBe('c');
		grow.get('a')!({ part: partOf(['late'], [['a', 'late']]), more: 0 });
		await first;
		expect(steps.shown.nodes.id).toEqual(['a', 'b', 'c']);
		expect(steps.growing).toBe('c');
		grow.get('c')!(grown);
		await second;
		expect(steps.shown.nodes.id).toEqual(['a', 'b', 'c', 'd', 'e']);

		steps.startPath('a');
		const [toB, toZ] = [steps.pathTo('b'), steps.pathTo('z')];
		find.get('b')!({ ...found, part: partOf(['late'], []), routes: [['a', 'b']] });
		expect(await toB).toBeNull();
		expect([steps.paths, steps.searching]).toEqual([null, 'z']);
		find.get('z')!(found);
		expect(await toZ).toMatchObject({ ids: ['a', 'z'] });
		expect(steps.has('late')).toBe(false);

		// A search given up for a node's neighbours is waited for no more, and may be asked again from the same node.
		steps.startPath('a');
		const given = steps.pathTo('b');
		const grows = steps.toggle('d');
		expect([steps.pathFrom, steps.searching, steps.growing]).toEqual(['a', null, 'd']);
		grow.get('d')!({ part: partOf([], []), more: 0 });
		find.get('b')!(found);
		await Promise.all([given, grows]);
	});

	it('take no step for a node that is selected already', () => {
		const steps = opened();
		steps.select('a');
		steps.select('b');
		steps.back();
		steps.select('a');
		expect([steps.selected, steps.ahead]).toEqual(['a', 'b was selected']);
		steps.back();
		expect([steps.selected, steps.behind]).toEqual([null, null]);
	});

	it('ask for nothing the graph has no way to ask', async () => {
		const steps = new GraphState();
		steps.open(base);
		await steps.toggle('c');
		steps.startPath('a');

		expect([steps.expands, steps.findsPaths]).toEqual([false, false]);
		expect([steps.behind, steps.pathFrom, steps.said]).toEqual([null, null, null]);
		expect(Object.keys(graphKeys(steps))).not.toContain('expand');
		expect(Object.keys(graphKeys(steps))).not.toContain('paths');
		expect(Object.keys(graphKeys(opened()))).toEqual(expect.arrayContaining(['expand', 'paths']));
	});

	it('drop an answer that comes once another graph is laid out, and say one that failed', async () => {
		let answer: (grown: Grown) => void = () => {};
		const steps = opened({ expand: () => new Promise((resolve) => (answer = resolve)) });
		const asked = steps.toggle('c');
		steps.lay(partOf(['c'], []), 'another');
		answer(grown);
		await asked;
		expect(steps.shown.nodes.id).toEqual(['c']);

		const refused = new Error('no');
		const failing = opened({ expand: () => Promise.reject(refused) });
		await failing.toggle('c');
		expect(failing.said).toMatchObject({ kind: 'failed', error: refused });
		expect(failing.growing).toBeNull();

		// What failed is said until the reader does something else.
		const again = failing.toggle('c');
		expect([failing.said, failing.growing]).toEqual([null, 'c']);
		await again;
		expect(failing.said).not.toBeNull();
		failing.move('a', [10, 0]);
		expect(failing.said).toBeNull();
	});

	it('find a path to a node not drawn yet, draw it and follow it, until it is closed', async () => {
		const steps = opened();
		steps.startPath('a');
		// A path has two ends.
		expect(await steps.pathTo('a')).toBeNull();
		expect(steps.pathFrom).toBe('a');

		// It is called what the search it was picked in called it.
		expect(await steps.pathTo('z', 'Zinkgruvan')).toEqual({
			ids: ['a', 'z'],
			what: 'a to Zinkgruvan',
		});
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
		const size = vi.fn(() => ({ width: 1200, height: 464 }));
		steps.measure = size;
		steps.open(base);
		expect([steps.behind, steps.ahead]).toEqual([null, null]);
		size.mockReturnValue({ width: 160, height: 464 });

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
			expand: async () => ({ ...grown, part: typed(grown.part, ['Lots', 'Bark']) }),
		});
		// Those the description states come first, though none is drawn, and stay as the first graph is laid out.
		steps.types.start(['Skepp']);
		steps.open(NO_GRAPH);
		steps.lay(typed(base, ['Ort', 'Styrman', 'Styrman']), 'another');
		await steps.toggle('c');
		steps.back();
		steps.lay(typed(partOf(['x', 'y'], []), ['Ahl', 'Bark']), 'another');

		// Another graph beside it, given the same types: they take their colours in the one order.
		const beside = new GraphState({}, steps.types);
		beside.open(typed(partOf(['x', 'y'], []), ['Kaj', 'Bark']));

		expect(steps.types.list).toEqual(['Skepp', 'Styrman', 'Ort', 'Bark', 'Lots', 'Ahl', 'Kaj']);
	});
});

describe('A graph of more than 200 nodes', () => {
	const ids = Array.from({ length: 201 }, (_, i) => `n${i}`);
	const large = (): GraphPart =>
		partOf(
			ids,
			ids.slice(1).map((id, i) => [ids[i]!, id] as const),
		);
	/** Every node where no layout of the page's own would put it. */
	const line: LaidOut = {
		idToIdx: new Map(ids.map((id, i) => [id, i])),
		x: Float32Array.from(ids, (_, i) => i * 1000),
		y: new Float32Array(ids.length),
		size: new Float32Array(ids.length),
		degree: new Uint32Array(ids.length).fill(1),
		edges: new Uint32Array(0),
		edgeRow: new Uint32Array(0),
	};
	const last = (steps: GraphState): Place | undefined => placesOf(steps)['n200'];

	it('is drawn where the worker laid it out, and laid out as it is drawn where none runs', async () => {
		vi.mocked(layoutApart).mockResolvedValueOnce(line);
		const steps = new GraphState();
		const part = large();
		await steps.arrange(part);
		steps.open(part);
		expect(last(steps)).toEqual([200_000, 0]);

		vi.mocked(layoutApart).mockRejectedValueOnce(new Error('no worker'));
		const other = large();
		await steps.arrange(other);
		steps.open(other);
		expect(steps.shown.nodes.length).toBe(201);
		expect(last(steps)).not.toEqual([200_000, 0]);
	});

	it('is laid out once for a fit asked twice, and not drawn over what the reader did meanwhile', async () => {
		const steps = new GraphState();
		let width = 1200;
		steps.measure = () => ({ width, height: 464 });
		steps.open(large());
		const wide = last(steps);
		width = 160;

		const first = Promise.withResolvers<LaidOut>();
		vi.mocked(layoutApart).mockReset().mockReturnValueOnce(first.promise);
		expect([steps.fitAsked(), steps.fitAsked()]).toEqual([true, true]);
		expect(layoutApart).toHaveBeenCalledOnce();
		expect(last(steps)).toEqual(wide);
		steps.select('n3');
		first.resolve(line);
		vi.mocked(layoutApart).mockResolvedValueOnce(line);
		expect(steps.fitAsked()).toBe(true);
		await vi.waitFor(() => expect(last(steps)).toEqual([200_000, 0]));
		// The fit is one step, after the selection: the first one's answer was no step.
		steps.back();
		expect([last(steps), steps.selected]).toEqual([wide, 'n3']);
	});
});
