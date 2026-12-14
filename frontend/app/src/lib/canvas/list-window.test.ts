import { describe, expect, it } from 'vitest';
import { offsetsOf, windowOf } from './list-window.ts';

/** Ten entries 20 pixels tall: entry `i` from `20 i` to `20 (i + 1)`. */
const ten = offsetsOf(10, () => 20);

describe('the entries a list draws', () => {
	it('starts each entry where the one before it ends, and the list where the last ends', () => {
		expect([...offsetsOf(3, (i) => [10, 30, 5][i]!)]).toEqual([0, 10, 40, 45]);
		expect([...offsetsOf(0, () => 20)]).toEqual([0]);
	});

	it('draws nothing of an empty list', () => {
		expect(
			windowOf(
				offsetsOf(0, () => 20),
				0,
				100,
				2,
			),
		).toEqual({ first: 0, end: 0 });
	});

	it('draws the entries the view shows, an entry whose top is at the view’s edge among them', () => {
		expect(windowOf(ten, 0, 40, 0)).toEqual({ first: 0, end: 3 });
		expect(windowOf(ten, 20, 40, 0)).toEqual({ first: 1, end: 4 });
		expect(windowOf(ten, 19, 1, 0)).toEqual({ first: 0, end: 2 });
	});

	it('draws the overscan on each side, never before the first entry or past the last', () => {
		expect(windowOf(ten, 100, 20, 2)).toEqual({ first: 3, end: 9 });
		expect(windowOf(ten, 0, 20, 5)).toEqual({ first: 0, end: 7 });
		expect(windowOf(ten, 180, 20, 5)).toEqual({ first: 4, end: 10 });
	});

	it('draws the last entries for a view scrolled past the end, and the first for one above the start', () => {
		expect(windowOf(ten, 500, 40, 0)).toEqual({ first: 9, end: 10 });
		expect(windowOf(ten, -30, 40, 0)).toEqual({ first: 0, end: 1 });
		expect(windowOf(ten, 40, -5, 0)).toEqual({ first: 2, end: 3 });
	});
});
