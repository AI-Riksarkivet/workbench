import { describe, expect, it } from 'vitest';
import { groupPlaces } from './atlas-regions.ts';

type Spot = readonly [x: number, y: number];

/** `n` points spread over a disc of radius `r` about `(x, y)`, the same every time. */
const disc = (n: number, x: number, y: number, r: number): Spot[] =>
	Array.from({ length: n }, (_, i) => {
		const [far, turn] = [r * Math.sqrt((i + 0.5) / n), i * 2.399963];
		return [x + far * Math.cos(turn), y + far * Math.sin(turn)];
	});

const MAP = { minX: 0, minY: 0, maxX: 100, maxY: 100 };

/** Where the groups lie, group `n` having the points `groups[n]`; `weigh` says how many rows a point stands for. */
function placed(
	groups: readonly (readonly Spot[])[],
	weigh: ((code: number) => number) | null = null,
) {
	const codes = groups.flatMap((points, code) => points.map(() => code));
	const points = groups.flat();
	const [xs, ys] = [points.map(([x]) => x), points.map(([, y]) => y)];
	return groupPlaces(codes, xs, ys, MAP, weigh && codes.map(weigh));
}

describe('where a group of points lies', () => {
	it('is the middle of its larger crowd, not of all its points, and the region round it', () => {
		const place = placed([[...disc(300, 20, 20, 6), ...disc(200, 80, 80, 6)]]).get(0)!;

		expect(Math.hypot(place.x - 20, place.y - 20)).toBeLessThan(2);
		expect(place.count).toBe(500);
		expect(place.box.maxX).toBeLessThan(30);
		expect(place.box.minX).toBeGreaterThan(10);
	});

	it('is where few of another group lie, though more of its own lie among them', () => {
		const place = placed([
			[...disc(150, 20, 20, 5), ...disc(120, 70, 70, 5)],
			disc(3000, 20, 20, 8),
		]).get(0)!;

		expect(Math.hypot(place.x - 70, place.y - 70)).toBeLessThan(1);
	});

	it('is nowhere for a group scattered over the map', () => {
		const every = (apart: number): Spot[] =>
			Array.from({ length: (100 / apart) ** 2 }, (_, i) => [
				(i % (100 / apart)) * apart + 0.5,
				Math.floor((i * apart) / 100) * apart + 0.5,
			]);

		for (const everywhere of [every(5), every(1)])
			expect([...placed([everywhere, disc(50, 30, 30, 1)]).keys()]).toEqual([1]);
	});

	it('is told by the points drawn, each as many as it stands for', () => {
		const groups = [disc(50, 20, 20, 3), disc(50, 60, 60, 3)];

		const places = placed(groups, (code) => (code === 0 ? 0 : 7));

		expect([...places.keys()]).toEqual([1]);
		expect(places.get(1)!.count).toBe(350);
	});
});
