import { describe, expect, it } from 'vitest';
import { Adjacency, lookOf, NODE, EDGE, relationName } from './graph-look.ts';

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
		expect(look.named).toEqual([1, 0, 2]);
	});

	it('marks a selected node and lights its edges, and leaves the rest of the graph as it is', () => {
		const look = lookOf(adjacency, { ...none, selected: 0 });

		expect([...look.nodes]).toEqual([NODE.selected, 0, 0, 0, 0]);
		expect([...look.edges]).toEqual([EDGE.lit, EDGE.normal, EDGE.normal]);
		expect(look.named).toEqual([0, 1]);
	});

	it('keeps the selection marked while another node is hovered', () => {
		const look = lookOf(adjacency, { ...none, hover: 3, selected: 0 });

		expect(look.nodes[0]).toBe(NODE.selected);
		expect(look.nodes[3]).toBe(NODE.hovered);
		expect(look.named.slice(0, 2)).toEqual([3, 0]);
	});

	it('isolates one type: the others and every edge that leaves it are dimmed', () => {
		const look = lookOf(adjacency, { ...none, shown: Uint8Array.from([1, 1, 0, 1, 0]) });

		expect([...look.nodes]).toEqual([0, 0, NODE.dimmed, 0, NODE.dimmed]);
		expect([...look.edges]).toEqual([EDGE.normal, EDGE.dimmed, EDGE.dimmed]);
	});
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
		expect(still.named).toEqual([1, 0]);
		expect(Array.from(pointed.nodes.slice(0, 3))).toEqual([NODE.normal, NODE.hovered, NODE.normal]);
		expect(pointed.named).toEqual([1, 0, 2]);
	});
});

describe('the words on a relationship', () => {
	it('reads its type as words, and falls back to a description short enough to be one', () => {
		expect(relationName('PART_OF', 'A is a part of B.')).toBe('part of');
		expect(relationName('', 'works at')).toBe('works at');
		expect(
			relationName('', 'A long sentence that describes how the two of them came to meet.'),
		).toBe('');
	});
});
