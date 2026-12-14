import { describe, expect, it } from 'vitest';
import {
	axisOf,
	closest,
	ladder,
	ladderWidth,
	pixelOf,
	shortestSpan,
	steps,
	unitMoment,
	BUCKET_PARTS,
} from './axis.ts';
import { words } from '#lib/gpu/core/words.ts';

/** Three hours at 3 kHz in the viewer's most buckets: 90 samples, 0.03 s, a bucket. */
const GRID = { sampleRate: 3000, samplesPerBucket: 90 };

describe('the bucket ladder', () => {
	it('draws a column in the least of 1, 2, 3, 4, 6, 8, 12, 16, 24 buckets that is no narrower than it', () => {
		const widthAt = (buckets: number): number => ladderWidth(ladder(buckets * BUCKET_PARTS));
		expect([0.4, 1, 1.01, 2, 2.5, 3, 3.5, 4.5, 6, 7, 9, 12.5, 17, 24, 25].map(widthAt)).toEqual([
			1, 1, 2, 2, 3, 3, 4, 6, 6, 8, 12, 16, 24, 24, 32,
		]);
		expect(ladder(5 * BUCKET_PARTS)).toEqual({ level: 1, triple: true });
		expect(ladder(8 * BUCKET_PARTS)).toEqual({ level: 3, triple: false });
	});
});

describe('the strip’s axis', () => {
	it('zooms on until one unit of its times is 24 pixels wide: a sample, a frame, never finer than the sound’s sample', () => {
		const sound = { sampleRate: 48_000, samplesPerBucket: 48 };
		// A recording labelled in its own samples: 1,200 pixels hold 50 of them.
		expect(shortestSpan(1200, 1, { num: 1, den: 48_000 }, sound, 600)).toBeCloseTo(50 / 48_000, 12);
		expect(shortestSpan(1200, 2, { num: 1, den: 48_000 }, sound, 600)).toBeCloseTo(50 / 48_000, 12);
		// A film labelled in frames, with or without sound: 50 frames.
		expect(shortestSpan(1200, 1, { num: 1, den: 25 }, sound, 600)).toBeCloseTo(2, 12);
		expect(shortestSpan(1200, 1, { num: 1, den: 25 }, null, 600)).toBeCloseTo(2, 12);
		// Times finer than the sound's sample (the player's microseconds, a 90 kHz timescale): the sample.
		expect(shortestSpan(1200, 1, { num: 1, den: 1_000_000 }, sound, 600)).toBeCloseTo(
			50 / 48_000,
			12,
		);
		expect(shortestSpan(1200, 1, { num: 1, den: 90_000 }, sound, 600)).toBeCloseTo(50 / 48_000, 12);
	});

	it('stops sooner where a column would be under a 65,536th of a bucket, or the recording past 2³¹ columns', () => {
		// A minute of 192 kHz in buckets of 1,920 samples, two device pixels a CSS pixel: a column of a 48th of
		// a sample would be 0.71 of a bucket part, so a column is one part, 34 to a sample.
		const hour = { sampleRate: 192_000, samplesPerBucket: 1920 };
		const span = shortestSpan(1000, 2, { num: 1, den: 192_000 }, hour, 60);
		expect(span).toBeCloseTo((2000 * 1920) / 192_000 / BUCKET_PARTS, 15);
		expect(axisOf({ start: 0, end: span }, 1000, 2, hour, null).bucketsQ).toBe(1);
		// Four hours with times in microseconds and no sound: 2³¹ columns are 6.7 µs each.
		expect(shortestSpan(1000, 1, { num: 1, den: 1_000_000 }, null, 14_400)).toBeCloseTo(
			(1000 * 14_400) / 2 ** 31,
			12,
		);
	});

	it('says a view is the closest when the shortest stretch would be drawn on the same columns', () => {
		const sound = { sampleRate: 48_000, samplesPerBucket: 480 };
		const base = { num: 1, den: 48_000 };
		const shortest = shortestSpan(1000, 2, base, sound, 600);
		// A 48th of a sample a column is 2.84 bucket parts, drawn as 3: a little longer than asked, and the closest.
		const at = axisOf({ start: 100, end: 100 + shortest }, 1000, 2, sound, null);
		expect(at.bucketsQ).toBe(3);
		expect(closest(at, 1000, sound, shortest)).toBe(true);
		expect(
			closest(
				axisOf({ start: 100, end: 100 + shortest * 1.5 }, 1000, 2, sound, at),
				1000,
				sound,
				shortest,
			),
		).toBe(false);
		// With no waveform the columns are the view's own.
		const plain = axisOf({ start: 5, end: 5 + 2 }, 1200, 1, null, null);
		expect(closest(plain, 1200, null, 2)).toBe(true);
		expect(closest(axisOf({ start: 5, end: 9 }, 1200, 1, null, null), 1200, null, 2)).toBe(false);
	});

	it('draws the waveform as steps from two pixels a bucket on', () => {
		const sound = { sampleRate: 48_000, samplesPerBucket: 48 };
		const bucket = 0.001;
		const at = (pixels: number, dpr: number) =>
			steps(axisOf({ start: 0, end: (1000 * bucket) / pixels }, 1000, dpr, sound, null));
		expect([at(1, 1), at(1.9, 1), at(2, 1), at(8, 1)]).toEqual([false, false, true, true]);
		expect([at(1.9, 2), at(2, 2), at(24 * 48, 2)]).toEqual([false, true, true]);
		expect(steps(axisOf({ start: 0, end: 0.01 }, 1000, 1, null, null))).toBe(false);
	});

	it('begins on a whole column of the recording and makes a column a whole number of bucket parts', () => {
		const axis = axisOf({ start: 10_740.004, end: 10_770.004 }, 1000, 1, GRID, null);
		expect(Number.isInteger(axis.bucketsQ)).toBe(true);
		// A column of 0.03 s is one bucket.
		expect(axis.bucketsQ).toBe(BUCKET_PARTS);
		expect(axis.columnSeconds).toBeCloseTo(0.03, 12);
		expect(axis.first).toBe(Math.round(10_740.004 / 0.03));
		expect(axis.start).toBe(axis.first * axis.columnSeconds);
	});

	it('keeps a column’s width to the bit through a scroll, which moves it by whole columns', () => {
		const held = axisOf({ start: 10_740, end: 10_757.3 }, 1000, 2, GRID, null);
		// Scrolled 37 CSS pixels from the view as drawn, the span a rounding away from what it was.
		const by = 37 * held.columnSeconds * held.dpr;
		const scrolled = axisOf(
			{ start: held.start + by, end: held.end + by + 1e-10 },
			1000,
			2,
			GRID,
			held,
		);
		expect(scrolled.bucketsQ).toBe(held.bucketsQ);
		expect(scrolled.columnSeconds).toBe(held.columnSeconds);
		expect(scrolled.first - held.first).toBe(74);
		// A span that asks for half a bucket part more or less (a holder's own arithmetic on its view) is the same zoom.
		const span = (parts: number): number => (parts * 2000 * 0.03) / BUCKET_PARTS;
		const near = axisOf({ start: 0, end: span(18_896.49) }, 1000, 2, GRID, null);
		expect(axisOf({ start: 3, end: 3 + span(18_896.51) }, 1000, 2, GRID, near).bucketsQ).toBe(
			18_896,
		);
		expect(axisOf({ start: 3, end: 3 + span(18_898) }, 1000, 2, GRID, near).bucketsQ).toBe(18_898);
		// The same view again is the same axis, so nothing is written for it.
		expect(axisOf({ start: scrolled.start, end: scrolled.end }, 1000, 2, GRID, scrolled)).toBe(
			scrolled,
		);
	});

	it('keeps a scroll’s columns with no waveform too, and takes a new width for a zoom', () => {
		const held = axisOf({ start: 100, end: 110 }, 800, 1, null, null);
		const scrolled = axisOf({ start: 100.5, end: 110.5 + 1e-12 }, 800, 1, null, held);
		expect(scrolled.columnSeconds).toBe(held.columnSeconds);
		expect(scrolled.bucketsQ).toBe(0);
		expect(axisOf({ start: 100, end: 105 }, 800, 1, null, held).columnSeconds).toBe(5 / 800);
	});
});

describe('a time on the GPU', () => {
	it('is the whole unit a moment falls in and how far into it, as two 32-bit words', () => {
		// 2 h 59 min 59.5 s at 48 kHz, and a moment a third of a sample on.
		const at = unitMoment(10_799.5 + 1 / 144_000, { num: 1, den: 48_000 });
		expect(at.unit).toBe(518_376_000);
		expect(at.fraction).toBeCloseTo(1 / 3, 3);
		expect(words(518_376_000)).toEqual([518_376_000, 0]);
		// Past 2³²: 13 hours of a 90 kHz clock.
		expect(words(2 ** 32 + 5)).toEqual([5, 1]);
		expect(words(-3)).toEqual([0, 0]);
	});

	it('is drawn by its whole-number distance from the view’s origin', () => {
		const base = { num: 1, den: 3000 };
		const axis = axisOf({ start: 10_740, end: 10_770 }, 1000, 1, GRID, null);
		// One bucket (90 samples) a pixel: sample 32,220,000 is at the left edge, 90 samples on a pixel further.
		expect(pixelOf(axis, 32_220_000, base)).toBeCloseTo(0, 9);
		expect(pixelOf(axis, 32_220_090, base)).toBeCloseTo(1, 9);
	});
});
