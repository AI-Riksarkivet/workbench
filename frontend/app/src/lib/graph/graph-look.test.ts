import { describe, expect, it } from 'vitest';
import { Adjacency, EDGE, edgeShares, litShare, lookOf, namedAtRest, NODE } from './graph-look.ts';

/** A path a – b – c, and d joined to e. */
const adjacency = new Adjacency(5, Uint32Array.from([0, 1, 1, 2, 3, 4]));
const none = { shown: null, hover: null, selected: null };

describe('what a graph draws lit and what it dims', () => {
	it('lights a hovered node, its neighbours and their edges, and dims everything else', () => {
		const look = lookOf(adjacency, { ...none, hover: 1 });

		expect([...look.nodes]).toEqual([
			NODE.normal,
			NODE.hovered,
			NODE.normal,
			NODE.dimmed,
			NODE.dimmed,
		]);
		expect([...look.edges]).toEqual([EDGE.lit, EDGE.lit, EDGE.dimmed]);
		expect([look.named, look.beside]).toEqual([[1], [0, 2]]);
	});

	it('marks a selected node and lights its edges, and leaves the rest of the graph as it is', () => {
		const look = lookOf(adjacency, { ...none, selected: 0 });

		expect([...look.nodes]).toEqual([NODE.selected, 0, 0, 0, 0]);
		expect([...look.edges]).toEqual([EDGE.lit, EDGE.normal, EDGE.normal]);
		expect([look.named, look.beside]).toEqual([[0], [1]]);
	});

	it('keeps the selection marked while another node is hovered', () => {
		const look = lookOf(adjacency, { ...none, hover: 3, selected: 0 });

		expect(look.nodes[0]).toBe(NODE.selected);
		expect(look.nodes[3]).toBe(NODE.hovered);
		expect(look.named).toEqual([3, 0]);
	});

	it('lights an edge pointed at and names the two it joins, and leaves all else as it is', () => {
		const look = lookOf(adjacency, { ...none, edge: 1 });

		expect([...look.edges]).toEqual([EDGE.normal, EDGE.lit, EDGE.normal]);
		expect([...look.nodes]).toEqual([0, 0, 0, 0, 0]);
		expect([look.named, look.beside]).toEqual([[1, 2], []]);
	});

	it('isolates one type: the others and every edge that leaves it are dimmed', () => {
		const look = lookOf(adjacency, { ...none, shown: Uint8Array.from([1, 1, 0, 1, 0]) });

		expect([...look.nodes]).toEqual([0, 0, NODE.dimmed, 0, NODE.dimmed]);
		expect([...look.edges]).toEqual([EDGE.normal, EDGE.dimmed, EDGE.dimmed]);
	});
});

describe('how strongly an edge at rest is drawn', () => {
	/** A picture 2,000 wide and tall: one edge between two nodes side by side, and `count` right across it. */
	const drawn = (count: number): Float32Array => {
		const ends = Array.from({ length: count }, (_, i) => (i / count) * 2000);
		const x = Float32Array.from([1000, 1090, ...ends.flatMap(() => [0, 2000])]);
		const y = Float32Array.from([1000, 1000, ...ends.flatMap((at) => [at, 2000 - at])]);
		return edgeShares(
			Uint32Array.from(x, (_, i) => i),
			x,
			y,
		);
	};

	it('is whole between two nodes side by side, and less the longer it is', () => {
		const [x, y] = [Float32Array.from([0, 100, 0, 1200]), Float32Array.from([0, 0, 200, 900])];
		const [near, longer, longest] = edgeShares(Uint32Array.from([0, 1, 0, 2, 0, 3]), x, y);

		expect(near).toBe(1);
		expect(longer).toBeLessThan(1);
		expect(longest).toBeLessThan(longer!);
	});

	it('leaves a few long edges easy to follow and to name, and quietens them, unnamed, where they would cover the picture', () => {
		const [near, one] = drawn(1);
		const [stillNear, ...many] = drawn(60);

		expect(one).toBeGreaterThan(0.5);
		expect(Math.max(...many)).toBeLessThan(0.25);
		// Quiet, and still there to be seen.
		expect(Math.min(...many)).toBeGreaterThan(0.1);
		expect([near, stillNear]).toEqual([1, 1]);
		expect(namedAtRest(drawn(1))).toEqual([0, 1]);
		expect(namedAtRest(drawn(60))).toEqual([0]);
	});
});

it('an edge is lit whole among a few, and fainter the more are lit with it, down to a share still seen', () => {
	expect([1, 24, 96, 5_000].map(litShare)).toEqual([1, 1, 0.5, 0.4]);
});

describe('a path followed', () => {
	it('is lit in its order and the rest dimmed, the keyboard’s node marked beside it, until a node is pointed at', () => {
		const along = [2, 1, 0];
		const look = lookOf(adjacency, { ...none, selected: 3, along, cursor: 4 });

		expect([...look.nodes]).toEqual([
			NODE.selected,
			NODE.normal,
			NODE.selected,
			NODE.dimmed,
			NODE.hovered,
		]);
		expect([...look.edges]).toEqual([EDGE.lit, EDGE.lit, EDGE.dimmed]);
		expect(look.named).toEqual([2, 1, 0, 4]);
		expect(lookOf(adjacency, { ...none, along, hover: 3 }).nodes[0]).toBe(NODE.dimmed);
	});
});

describe('a type isolated around a selection', () => {
	it('names and lights only the selection’s neighbours of that type, and every neighbour of a hovered node', () => {
		const shown = Uint8Array.from([1, 0, 0, 0, 0]);
		const still = lookOf(adjacency, { ...none, shown, selected: 1 });
		const pointed = lookOf(adjacency, { ...none, shown, hover: 1 });

		expect([...still.edges]).toEqual([EDGE.lit, EDGE.dimmed, EDGE.dimmed]);
		expect([still.named, still.beside]).toEqual([[1], [0]]);
		expect(Array.from(pointed.nodes.slice(0, 3))).toEqual([NODE.normal, NODE.hovered, NODE.normal]);
		expect([pointed.named, pointed.beside]).toEqual([[1], [0, 2]]);
	});
});
