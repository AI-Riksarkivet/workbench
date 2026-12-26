import { describe, expect, it } from 'vitest';
import {
	between,
	neighboursOf,
	pathSentence,
	pathSteps,
	towards,
	visible,
	withoutExpansion,
	type Expansion,
	type FoundPaths,
	type GraphPart,
} from './graph-parts.ts';

type Link = readonly [from: string, to: string, type?: string, weight?: number, said?: string];

/** A graph of `ids`, each node named by its id in capitals. */
const partOf = (ids: readonly string[], links: readonly Link[] = []): GraphPart => ({
	nodes: {
		length: ids.length,
		id: [...ids],
		name: ids.map((id) => id.toUpperCase()),
		type: ids.map(() => ''),
	},
	edges: {
		length: links.length,
		source: links.map(([a]) => a),
		target: links.map(([, b]) => b),
		type: links.map(([, , type]) => type ?? ''),
		weight: Float64Array.from(links, ([, , , weight]) => weight ?? 1),
		description: links.map(([, , , , said]) => said ?? ''),
	},
});
const base = partOf(['a', 'b', 'c'], [['a', 'b']]);
const grown = (of: string, ids: string[], links: Link[]): Expansion => ({
	of,
	part: partOf(ids, links),
	more: 0,
});
const drawn = (part: GraphPart) => ({
	nodes: part.nodes.id,
	edges: part.edges.source.map((from, e) => `${from}${part.edges.target[e]}`),
});

describe('what is drawn of a graph', () => {
	it('is the first answer and what each expansion added, a node and an edge two of them hold once', () => {
		const expansions = [
			grown(
				'b',
				['d'],
				[
					['b', 'd'],
					['a', 'b'],
				],
			),
			grown(
				'c',
				['d', 'e'],
				[
					['c', 'd'],
					['b', 'd'],
					['c', 'e'],
					['e', 'gone'],
				],
			),
		];

		expect(drawn(visible({ base, expansions, only: null, paths: null }))).toEqual({
			nodes: ['a', 'b', 'c', 'd', 'e'],
			edges: ['ab', 'bd', 'cd', 'ce'],
		});
	});

	it('is a node and its neighbours once narrowed to it, and a path found from there whole', () => {
		const paths: FoundPaths = {
			part: partOf(
				['a', 'd', 'e'],
				[
					['a', 'd'],
					['d', 'e'],
				],
			),
			routes: [['a', 'd', 'e']],
			total: 1,
			steps: 2,
			mostSteps: 6,
			cut: null,
		};

		expect(drawn(visible({ base, expansions: [], only: 'a', paths: null }))).toEqual({
			nodes: ['a', 'b'],
			edges: ['ab'],
		});
		expect(visible({ base, expansions: [], only: 'a', paths }).nodes.id).toEqual([
			'a',
			'b',
			'd',
			'e',
		]);
	});
});

describe('an expansion taken away', () => {
	it('takes along those of nodes only it had added, one after another, and leaves those of nodes still shown', () => {
		const expansions = [
			grown('a', ['d'], []),
			grown('d', ['e'], []),
			grown('e', ['f'], []),
			grown('b', ['g'], []),
		];

		expect(withoutExpansion(base, expansions, 'a').map((e) => e.of)).toEqual(['b']);
	});
});

describe('the edges between two nodes', () => {
	it('are those that run as the one asked of does, then those that run back', () => {
		const edges = Uint32Array.from([0, 1, 1, 0, 0, 2, 0, 1]);

		expect(between(edges, 0)).toEqual([[0, 3], [1]]);
		expect(between(edges, 1)).toEqual([[1], [0, 3]]);
		expect(between(edges, 2)).toEqual([[2], []]);
	});
});

describe('what a node relates to', () => {
	it('is each node once a way, all the relationships that way said together, and how many there are past the most', () => {
		const part = partOf(
			['a', 'b', 'c', 'd'],
			[
				['a', 'b', 'MET', 1, 'They met.'],
				['b', 'a', 'PAYS'],
				['a', 'b', 'WORKS_FOR'],
				['c', 'd'],
				['c', 'a'],
			],
		);

		expect(neighboursOf(part, 'a', 2)).toEqual({
			neighbours: [
				{
					id: 'b',
					name: 'B',
					type: '',
					out: true,
					relation: 'met, works for',
					said: ['They met.'],
				},
				{ id: 'b', name: 'B', type: '', out: false, relation: 'pays', said: [] },
			],
			more: 1,
		});
	});
});

describe('a path in words', () => {
	it('says each step the way its relationship runs, by the one that joins the two most', () => {
		const part = partOf(
			['a', 'b', 'c'],
			[
				['a', 'b', 'MET', 1],
				['a', 'b', 'WORKS_FOR', 4, 'A has worked for B since spring.<SEP>B pays A.'],
				['c', 'b', '', 1],
			],
		);
		const steps = pathSteps(part, ['a', 'b', 'c']);

		expect(steps).toEqual([
			{
				from: 'A',
				to: 'B',
				relation: 'works for',
				said: ['A has worked for B since spring.', 'B pays A.'],
				forward: true,
			},
			{ from: 'B', to: 'C', relation: '', said: [], forward: false },
		]);
		expect(pathSentence(steps)).toBe('A works for B; C relates to B');
	});
});

describe('the arrow keys across a graph', () => {
	it('go to the nearest node that way, one ahead before one nearer but aside, and stay where there is none', () => {
		//                0  ahead  aside  behind  far
		const x = [0, 50, 30, -20, 200];
		const y = [0, 0, 30, 0, -20];

		expect(towards(x, y, 0, 'ArrowRight')).toBe(1);
		expect(towards(x, y, 0, 'ArrowLeft')).toBe(3);
		expect(towards(x, y, 0, 'ArrowDown')).toBe(2);
		expect(towards(x, y, 0, 'ArrowUp')).toBe(0);
	});
});
