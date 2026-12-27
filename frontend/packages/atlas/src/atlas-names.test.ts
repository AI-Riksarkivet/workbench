import { describe, expect, it } from 'vitest';
import { clusterNames, levelAt, nameOpacity, saidOf } from './atlas-names.ts';

describe('a cluster’s name', () => {
	const topics = { codes: [0, 0, 1, 1, 1, 0], labels: ['Courts', 'Shipping', ''] };

	it('is the topic nearly all of its points carry beside its number, and its number alone where they carry none or several', () => {
		const names = clusterNames([0, 0, 1, 1, 2, 2], topics);

		expect([...names.values()].map(saidOf)).toEqual(['Courts #0', 'Shipping #1', 'cluster #2']);
	});
});

describe('a name’s opacity', () => {
	it('is whole until the group fills the view, and gone once the view is well inside the group', () => {
		expect(nameOpacity(950, 1000)).toBe(1);
		expect(nameOpacity(1300, 1000)).toBe(0);
		expect(nameOpacity(1150, 1000)).toBeGreaterThan(0);
		expect(nameOpacity(1150, 1000)).toBeLessThan(1);
	});
});

describe('how fine the names are', () => {
	it('is the broadest at the fit and farther off, a level finer each time the reader comes as much closer', () => {
		expect([0.5, 1, 1.7, 1.8, 3.5, 3.6, 50].map((zoom) => levelAt(zoom, 3))).toEqual([
			0, 0, 0, 1, 1, 2, 2,
		]);
		expect(levelAt(50, 1)).toBe(0);
	});
});
