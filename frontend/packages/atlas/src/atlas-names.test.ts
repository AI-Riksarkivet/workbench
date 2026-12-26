import { describe, expect, it } from 'vitest';
import { clusterNames, groupPlaces, nameOpacity } from './atlas-names.ts';

describe('where a group’s name stands', () => {
	it('is the middle of its points, with how many and how far they spread', () => {
		const places = groupPlaces([0, 0, 1, 1], [0, 2, 100, 104], [0, 0, 50, 50]);

		expect(places.get(0)).toMatchObject({ x: 1, y: 0, count: 2, spread: 1 });
		expect(places.get(1)).toMatchObject({ x: 102, y: 50, count: 2, spread: 2 });
	});

	it('leaves out the points hidden or not arrived, and the noise', () => {
		const drawn = Uint8Array.from([1, 0, 1, 1]);
		const places = groupPlaces([0, 0, -1, 1], [0, 10, 40, 80], [0, 0, 0, 0], drawn);

		expect([...places.keys()]).toEqual([0, 1]);
		expect(places.get(0)).toMatchObject({ x: 0, count: 1 });
	});

	it('gives no place to a group scattered over the whole map', () => {
		// Group 5 lies at all four corners: its middle is nowhere near any of it.
		const places = groupPlaces(
			[5, 5, 5, 5, 6, 6],
			[0, 100, 0, 100, 10, 11],
			[0, 0, 100, 100, 5, 5],
		);

		expect([...places.keys()]).toEqual([6]);
	});
});

describe('a cluster’s name', () => {
	const topics = { codes: [0, 0, 1, 1, 1, 0], labels: ['Courts', 'Shipping', ''] };

	it('is the topic nearly all of its points carry, and its number where they carry none or several', () => {
		const names = clusterNames([0, 0, 1, 1, 2, 2], topics);

		expect(names.get(0)).toEqual({ text: 'Courts', number: null });
		expect(names.get(1)).toEqual({ text: 'Shipping', number: null });
		expect(names.get(2)).toEqual({ text: '#2', number: null });
	});

	it('keeps the number apart from a topic two clusters share', () => {
		const names = clusterNames([0, 1], { codes: [0, 0], labels: ['Courts'] });

		expect([...names.values()]).toEqual([
			{ text: 'Courts', number: '#0' },
			{ text: 'Courts', number: '#1' },
		]);
	});
});

describe('a name’s opacity', () => {
	it('is whole while the group is a part of the view, and gone once the view is inside the group', () => {
		expect(nameOpacity(80, 1000)).toBe(1);
		expect(nameOpacity(1200, 1000)).toBe(0);
		expect(nameOpacity(450, 1000)).toBeGreaterThan(0);
		expect(nameOpacity(450, 1000)).toBeLessThan(1);
	});
});
