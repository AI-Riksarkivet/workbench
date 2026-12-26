import { describe, expect, it } from 'vitest';
import { buildCategoryLegend, Ranks } from './atlas-legend.ts';

const isNone = (code: number): boolean => code < 0;

describe('which group takes which colour', () => {
	it('is told by size, and kept once told from every point there is, whatever is read after', () => {
		const ranks = new Ranks();
		const points = {};

		const first = ranks.read(points, 'topic', [1, 1, 1, 0, 0, 2, -1], isNone, { settled: true });
		expect([...first]).toEqual([
			[1, 0],
			[0, 1],
			[2, 2],
		]);
		const later = ranks.read(points, 'topic', [2, 2, 2, 2, 3, 1], isNone, { settled: true });
		expect([...later]).toEqual([...first, [3, 3]]);
	});

	it('is told anew while points are arriving, and for other points', () => {
		const ranks = new Ranks();
		const points = {};

		ranks.read(points, 'topic', [0, 0, 1], isNone, { settled: false });
		expect([...ranks.read(points, 'topic', [0, 1, 1], isNone, { settled: true }).keys()]).toEqual([
			1, 0,
		]);
		expect([...ranks.read({}, 'topic', [0, 0, 1], isNone, { settled: true }).keys()]).toEqual([
			0, 1,
		]);
	});

	it('weighs a sample’s points by the rows each stands for', () => {
		const stands = Float32Array.from([10, 1, 1, 1, 0]);

		const told = new Ranks().read({}, 'topic', [0, 1, 1, 1, 2], isNone, { stands, settled: true });

		expect([...told.keys()]).toEqual([0, 1]);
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
