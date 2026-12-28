import { describe, expect, it } from 'vitest';
import { buildCategoryLegend, Ranks } from './atlas-legend.ts';

const isNone = (code: number): boolean => code < 0;

describe('which group takes which colour', () => {
	it('is told by size, and kept once told from every point there is, whatever is read after', () => {
		const ranks = new Ranks();
		const points = {};

		const first = ranks.read(points, 'topic', [1, 1, 1, 0, 0, 2, -1], isNone, { settled: true })!;
		expect([...first]).toEqual([
			[1, 0],
			[0, 1],
			[2, 2],
		]);
		const later = ranks.read(points, 'topic', [2, 2, 2, 2, 3, 1], isNone, { settled: true })!;
		expect([...later]).toEqual([...first, [3, 3]]);
	});

	it('is not told while the points to tell it by are arriving, and told anew for other points', () => {
		const ranks = new Ranks();
		const points = {};

		expect(ranks.read(points, 'topic', [0, 0, 1], isNone, { settled: false })).toBeNull();
		const told = ranks.read(points, 'topic', [0, 1, 1], isNone, { settled: true })!;
		expect([...told.keys()]).toEqual([1, 0]);
		// One met while more are on their way is appended there and then, and stays where it was put.
		const met = ranks.read(points, 'topic', [0, 1, 1, 3], isNone, { settled: false });
		expect(met).toEqual(new Map([...told, [3, 2]]));
		expect(ranks.read(points, 'topic', [2, 2, 2, 3], isNone, { settled: true })).toEqual(
			new Map([...met!, [2, 3]]),
		);
		expect([...ranks.read({}, 'topic', [0, 0, 1], isNone, { settled: true })!.keys()]).toEqual([
			0, 1,
		]);
	});

	it('is told of a sampled map from its sample alone, whatever part of the rest its view shows', () => {
		const toldBeside = (read: number[]): number[] => [
			...new Ranks()
				.read({}, 'topic', read, isNone, { sample: () => [0, 0, 1], settled: true })!
				.keys(),
		];

		expect([toldBeside([1, 1, 1, 2]), toldBeside([0, 2])]).toEqual([
			[0, 1, 2],
			[0, 1, 2],
		]);
	});
});

describe('a legend of categories', () => {
	it('lists the largest first and the points of none last, those past the hues in one grey', () => {
		const channel = { codes: [2, 2, 2, 2, 0, 0, 1], labels: ['Trade', 'Law', ''] };
		const slotOf = new Map([
			[0, 0],
			[1, 1],
		]);

		const rows = buildCategoryLegend(channel, { slotOf, hues: 1 }, null, true);

		expect(rows.map(({ label, count, frac }) => [label, count, frac])).toEqual([
			['Trade', 2, 1],
			['Law', 1, 0.5],
			['No value', 4, 0],
		]);
		expect(rows[0]!.color).not.toBe(rows[1]!.color);
	});
});
