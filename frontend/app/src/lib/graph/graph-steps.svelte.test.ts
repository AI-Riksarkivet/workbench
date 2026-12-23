import { describe, expect, it, vi } from 'vitest';
import type { FoundPaths, GraphPart, Grown } from '#lib/api/graph.api.ts';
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
		neighbours: async () => grown,
		paths: async () => found,
		...reads,
	});
	steps.open(base);
	return steps;
}
const placesOf = (steps: GraphSteps): Record<string, [number, number]> =>
	Object.fromEntries(
		steps.shown.nodes.id.map((id, i) => [id, [steps.laid.x[i]!, steps.laid.y[i]!]]),
	);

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
