import { describe, expect, it } from 'vitest';
import { decodedBytes, maskBytes, planMasks, reachOf, touches, within } from './mask-residency.ts';

describe('the reach of a view', () => {
	const view = { x: 100, y: 200, width: 400, height: 100 };

	it('grows the view by the margin of its own size on each side', () => {
		expect(reachOf(view, 0.25)).toEqual({ x: 0, y: 175, width: 600, height: 150 });
	});

	it('reaches everything while no view is known', () => {
		expect(reachOf(null)).toBeNull();
		expect(touches({ x: -1e9, y: -1e9, w: 1, h: 1 }, null)).toBe(true);
		expect(within(view, null)).toBe(true);
	});

	it('counts a box touching its edge as within it, and one past it as not', () => {
		expect(touches({ x: 0, y: 0, w: 100, h: 200 }, view)).toBe(true);
		expect(touches({ x: 0, y: 0, w: 99, h: 200 }, view)).toBe(false);
	});

	it('says a view moved past the region it was planned for', () => {
		const region = reachOf(view, 0.25);
		expect(within({ x: 50, y: 180, width: 400, height: 100 }, region)).toBe(true);
		expect(within({ x: 250, y: 200, width: 400, height: 100 }, region)).toBe(false);
	});
});

describe('which masks to decode and which to release', () => {
	const each = (rows: number[], size: number) => new Map(rows.map((row) => [row, size]));

	it('decodes only the masks within reach that are not kept', () => {
		expect(planMasks([1, 2, 3], [1, 2, 3], [2], each([2], 10), 100)).toEqual({
			load: [1, 3],
			release: [],
		});
	});

	it('keeps every decoded mask while their bytes fit the budget, however far out of reach', () => {
		expect(planMasks([5], [5], [1, 2, 3], each([1, 2, 3], 10), 30)).toEqual({
			load: [5],
			release: [],
		});
	});

	it('past the budget, releases the least recently within reach outside the band, never one inside it', () => {
		// 3 is out of reach but within the band: kept, so coming back costs no decode.
		expect(planMasks([4], [3, 4], [1, 2, 3, 4], each([1, 2, 3, 4], 10), 25)).toEqual({
			load: [],
			release: [1, 2],
		});
	});

	it('keeps every mask within the band, above the budget when they hold more', () => {
		expect(planMasks([1], [1, 3, 4], [9, 3, 4, 1], each([9, 3, 4, 1], 10), 10)).toEqual({
			load: [],
			release: [9],
		});
	});
});

describe('what a decoded mask holds', () => {
	it('is its texture and its bitmap, four bytes a pixel each', () => {
		expect(decodedBytes(48, 48)).toBe(18_432);
	});
});

describe("a mask's bytes", () => {
	it('are the base64 payload of its data URL', () => {
		expect([...(maskBytes('data:image/png;base64,iVBORw==') ?? [])]).toEqual([
			0x89, 0x50, 0x4e, 0x47,
		]);
	});

	it('are none for a URL that is not base64 data', () => {
		expect(maskBytes('data:image/svg+xml,%3Csvg%3E')).toBeNull();
		expect(maskBytes('https://example.org/m.png')).toBeNull();
	});
});
