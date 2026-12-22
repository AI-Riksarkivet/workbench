import { describe, expect, it } from 'vitest';
import { graphNames, type GraphOnCanvas, type NamesAsked } from './graph-names.ts';

/** Two nodes 300 px apart, the second to the left of the first, and a third far off the canvas. */
const on: GraphOnCanvas = {
	width: 800,
	height: 600,
	x: [500, 200, 5000],
	y: [300, 300, 300],
	diameter: [20, 20, 20],
	edges: [0, 1, 0, 2],
};
const asked: NamesAsked = {
	named: [],
	ranked: [0, 1, 2],
	open: () => true,
	name: (i) => ['Ada', 'Hamnen', 'Far away'][i]!,
	lit: [],
	others: [0, 1],
	relation: () => 'works at',
	measure: (text, px) => ({ width: text.length * px * 0.5, height: px * 1.4 }),
};

describe('the names on a graph', () => {
	it('stand under their nodes, none for a node off the canvas', () => {
		const { nodes } = graphNames(on, asked);

		expect(nodes.map((n) => n.text)).toEqual(['Ada', 'Hamnen']);
		expect(nodes[0]!.x).toBe(500);
		expect(nodes[0]!.y).toBeGreaterThan(310);
	});

	it('name a relationship along its edge between the two nodes, never upside down', () => {
		const { edges } = graphNames(on, asked);

		// The edge runs right to left; its name reads left to right.
		expect(edges).toEqual([{ edge: 0, text: 'works at', x: 350, y: 300, turn: [1, -0] }]);
	});

	it('leave a relationship unnamed where its edge is shorter than its name', () => {
		const near = { ...on, x: [260, 200, 5000] };

		// Lit, as a hovered node's edges are, so only the line's length can keep the name off it.
		expect(graphNames(near, { ...asked, lit: [0], others: [] }).edges).toEqual([]);
	});

	it('name the best connected nodes even where other nodes lie on every side of them', () => {
		// A hub ringed by twelve nodes, closer than its name is wide.
		const turns = Array.from({ length: 12 }, (_, i) => (i / 12) * 2 * Math.PI);
		const crowd: GraphOnCanvas = {
			...on,
			x: [400, ...turns.map((t) => 400 + 30 * Math.cos(t))],
			y: [300, ...turns.map((t) => 300 + 30 * Math.sin(t))],
			diameter: Array(13).fill(20),
			edges: [],
		};
		const name = (i: number): string => (i === 0 ? 'The hub of all of them' : '');

		expect(graphNames(crowd, { ...asked, ranked: [0], name }).nodes).toHaveLength(1);
	});

	it('keep clear of what is laid over the canvas, the selection’s too', () => {
		// A legend under the second node, on the side its name stands on.
		const legend = { left: 150, top: 312, width: 120, height: 40 };
		const { nodes } = graphNames({ ...on, overlays: [legend] }, { ...asked, named: [1] });
		const name = nodes.find((n) => n.node === 1)!;
		const { width, height } = asked.measure(name.text, 12);

		const apart =
			name.x + width / 2 <= legend.left ||
			name.x - width / 2 >= legend.left + legend.width ||
			name.y + height / 2 <= legend.top ||
			name.y - height / 2 >= legend.top + legend.height;
		expect(apart).toBe(true);
	});

	it('name the selection and leave out what is dimmed', () => {
		const { nodes } = graphNames(on, { ...asked, named: [1], open: () => false });

		expect(nodes.map((n) => n.text)).toEqual(['Hamnen']);
	});
});
