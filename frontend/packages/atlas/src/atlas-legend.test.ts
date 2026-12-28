import { describe, expect, it } from 'vitest';
import { buildCategoryLegend, buildClusterLegend, Ranks } from './atlas-legend.ts';

describe('which group takes which colour', () => {
	it('is told by size, and kept once told from every point there is, whatever is read after', () => {
		const ranks = new Ranks();
		const points = {};

		const first = ranks.read(points, 'topic', [1, 1, 1, 0, 0, 2, -1], {
			labels: null,
			settled: true,
		})!;
		expect([...first]).toEqual([
			[1, 0],
			[0, 1],
			[2, 2],
		]);
		const later = ranks.read(points, 'topic', [2, 2, 2, 2, 3, 1], { labels: null, settled: true })!;
		expect([...later]).toEqual([...first, [3, 3]]);
	});

	it('is not told while the points to tell it by are arriving, and told anew for other points', () => {
		const ranks = new Ranks();
		const points = {};

		expect(ranks.read(points, 'topic', [0, 0, 1], { labels: null, settled: false })).toBeNull();
		const told = ranks.read(points, 'topic', [0, 1, 1], { labels: null, settled: true })!;
		expect([...told.keys()]).toEqual([1, 0]);
		// One met while more are on their way is appended there and then, and stays where it was put.
		const met = ranks.read(points, 'topic', [0, 1, 1, 3], { labels: null, settled: false });
		expect(met).toEqual(new Map([...told, [3, 2]]));
		expect(ranks.read(points, 'topic', [2, 2, 2, 3], { labels: null, settled: true })).toEqual(
			new Map([...met!, [2, 3]]),
		);
		expect([
			...ranks.read({}, 'topic', [0, 0, 1], { labels: null, settled: true })!.keys(),
		]).toEqual([0, 1]);
	});

	it('is told of a sampled map from its sample alone, and of a group the sample holds none of by its number or its name, whatever part of the rest its view shows', () => {
		const toldBeside = (read: number[], labels: string[] | null): (string | number)[] =>
			[
				...new Ranks()
					.read({}, 'topic', read, { labels, sample: () => [0, 0, 1], settled: true })!
					.keys(),
			].map((code) => labels?.[code] ?? code);

		expect([
			toldBeside([1, 1, 1, 2, 2, 3], null),
			toldBeside([0, 2, 3, 3], null),
			// A label's code is its place among those that arrived, which the view decides too.
			toldBeside([1, 1, 1, 2, 2, 3], ['Trade', 'Law', 'War', 'Art']),
			toldBeside([0, 2, 3, 3], ['Trade', 'Law', 'Art', 'War']),
		]).toEqual([
			[0, 1, 2, 3],
			[0, 1, 2, 3],
			['Trade', 'Law', 'Art', 'War'],
			['Trade', 'Law', 'Art', 'War'],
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

it('gives groups of one size the same hues and rows whichever of them arrived first', () => {
	const drawn = (labels: string[]) => {
		const codes = Int32Array.of(0, 1, 2, 2);
		const slotOf = new Ranks().read({}, 'topic', codes, { labels, settled: true })!;
		return buildCategoryLegend({ codes, labels }, { slotOf, hues: 12 }, null, true).map(
			({ label, color }) => [label, color],
		);
	};
	expect(drawn(['Maps', 'Deeds', 'Letters'])).toEqual(drawn(['Deeds', 'Maps', 'Letters']));
	expect(drawn(['Maps', 'Deeds', 'Letters']).map(([label]) => label)).toEqual([
		'Letters',
		'Deeds',
		'Maps',
	]);
	// Numbers too far apart to be counted in place are met in the order they arrive.
	const clusters = (ids: number[]) =>
		buildClusterLegend(ids, { slotOf: new Map(), hues: 12 }, null, true).map(({ id }) => id);
	expect(clusters([2_000_000_000, 3, 5, 5])).toEqual([5, 3, 2_000_000_000]);
});
