import { describe, expect, it } from 'vitest';
import { clampView, follow, panBy, showing, xOf, zoomAt } from './view.ts';

describe('a view of the time axis', () => {
	it('zooms about a moment, which stays where it was on the axis', () => {
		const view = zoomAt({ start: 0, end: 10 }, 5, 2, 100);
		expect(view).toEqual({ start: 2.5, end: 7.5 });
		expect(xOf(view, 5, 200)).toBe(100);
	});

	it('stopped at the shortest stretch it may show, still keeps the moment where it was', () => {
		// A zoom of a thousand about 105, held to 5 seconds: 105 was the middle and stays it.
		expect(zoomAt({ start: 100, end: 110 }, 105, 1000, 10_800, 5)).toEqual({
			start: 102.5,
			end: 107.5,
		});
		// Three quarters across before, three quarters across after.
		expect(zoomAt({ start: 100, end: 110 }, 107.5, 1000, 10_800, 4)).toEqual({
			start: 104.5,
			end: 108.5,
		});
	});

	it('is kept inside the recording, and no shorter than a tenth of a second', () => {
		expect(clampView({ start: -3, end: 4 }, 10)).toEqual({ start: 0, end: 7 });
		expect(
			zoomAt({ start: 0, end: 1 }, 0.5, 100, 10).end -
				zoomAt({ start: 0, end: 1 }, 0.5, 100, 10).start,
		).toBeCloseTo(0.1);
		expect(panBy({ start: 8, end: 10 }, 5, 10)).toEqual({ start: 8, end: 10 });
	});

	it('keeps its length through a scroll and a follow, however short', () => {
		// A millisecond shown, as a strip zoomed to its samples holds it: moved, never widened to the plain bound.
		const view = { start: 100, end: 100.001 };
		const scrolled = panBy(view, 0.0005, 10_800);
		expect(scrolled.start).toBeCloseTo(100.0005, 9);
		expect(scrolled.end - scrolled.start).toBeCloseTo(0.001, 9);
		const followed = follow(view, 100.002, 10_800, 0.1);
		expect(followed.end - followed.start).toBeCloseTo(0.001, 9);
		expect(followed.end).toBeCloseTo(100.0021, 9);
	});

	it('brings a stretch in whole and clear of its edges, no closer or wider than it must be', () => {
		const view = { start: 10, end: 20 };
		expect(showing(view, 12, 14, 100)).toEqual(view);
		expect(showing(view, 19, 22, 100)).toEqual({ start: 12.5, end: 22.5 });
		expect(showing(view, 5, 6, 100)).toEqual({ start: 4.5, end: 14.5 });
		// Longer than the view: the whole of it, a twentieth clear on each side. At the recording's end, up to that.
		const wide = showing(view, 30, 48, 100);
		expect([wide.start, wide.end]).toEqual([expect.closeTo(29), expect.closeTo(49)]);
		expect(showing(view, 99, 100, 100)).toEqual({ start: 90, end: 100 });
	});

	it('moves to show a playhead that left it, and not while it is inside', () => {
		const view = { start: 0, end: 10 };
		expect(follow(view, 5, 100)).toBe(view);
		expect(follow(view, 12, 100, 0.1)).toEqual({ start: 3, end: 13 });
	});
});
