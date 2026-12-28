import { describe, expect, it } from 'vitest';
import {
	clockDecimals,
	formatClock,
	formatClockRange,
	formatClockTo,
	formatFrameClock,
	mediaLength,
	scrubPosition,
	scrubTime,
	SCRUB_STEPS,
	spanAt,
} from './clock.ts';

const spans = [
	{ start: 1, end: 2 },
	{ start: 2, end: 4 },
	{ start: 6, end: 8 },
];

describe('spanAt', () => {
	it('is the span that holds the playhead', () => {
		expect(spanAt(spans, 1)).toBe(0);
		expect(spanAt(spans, 3.9)).toBe(1);
		expect(spanAt(spans, 7)).toBe(2);
	});
	it('in a gap, is the span that began last before the playhead', () => {
		expect(spanAt(spans, 5)).toBe(1);
		expect(spanAt(spans, 9)).toBe(2);
	});
	it('is the span an element was sent to the start of, by what its clock reads there', () => {
		// Measured in Chromium 160: sent to 7.9379375 s an element reads 7.937937, and to 8.084079166666667 s, 8.084078.
		const lines = [
			{ start: 5, end: 7.9379375 },
			{ start: 7.9379375, end: 8.084079166666667 },
			{ start: 8.084079166666667, end: 9 },
		];
		expect([7.937936, 7.937937, 8.084077, 8.084078].map((t) => spanAt(lines, t))).toEqual([
			0, 1, 1, 2,
		]);
	});
	it('is -1 before the first span begins, and for no spans', () => {
		expect(spanAt(spans, 0.5)).toBe(-1);
		expect(spanAt([], 3)).toBe(-1);
	});
});

describe('formatClock', () => {
	it('reads minutes and seconds, and hours from an hour on', () => {
		expect(formatClock(4.4)).toBe('0:04');
		expect(formatClock(3725)).toBe('1:02:05');
	});
	it('reads 0:00 for a length not yet known', () => {
		expect(formatClock(Number.NaN)).toBe('0:00');
	});
});

describe('a clock finer than a second', () => {
	it('needs one more decimal for each tenth a stretch is shorter than ten seconds, up to the unit', () => {
		expect([3 * 3600, 10, 9.99, 3, 1, 0.5, 0.02, 0.001].map((l) => clockDecimals(l))).toEqual([
			0, 0, 1, 1, 1, 2, 3, 4,
		]);
		// Two samples of 16 kHz: to the sample (62.5 µs is told apart by five decimals), and no finer.
		expect(clockDecimals(2 / 16_000, 1 / 16_000)).toBe(5);
		expect(clockDecimals(1e-9, 1 / 16_000)).toBe(5);
		// A film's frames of a 25th are told apart by two.
		expect(clockDecimals(0.04, 1 / 25)).toBe(2);
		expect(clockDecimals(0.5, 1)).toBe(0);
	});

	it('reads to the decimals asked, carrying a rounding into the seconds and the minutes', () => {
		expect(formatClockTo(10_799.98765, 3)).toBe('2:59:59.988');
		expect(formatClockTo(59.9996, 3)).toBe('1:00.000');
		expect(formatClockTo(3.5, 0)).toBe('0:04');
		expect(formatClockTo(Number.NaN, 2)).toBe('0:00.00');
	});

	it('reads a stretch to what its own length needs, and to a least where one is asked', () => {
		expect(formatClockRange(1.5, 4.5)).toBe('0:01.5–0:04.5');
		expect(formatClockRange(60, 10_800)).toBe('1:00–3:00:00');
		// A region two samples long, three hours along, reads as two different times.
		expect(formatClockRange(10_740, 10_740 + 2 / 48_000, 1 / 48_000)).toBe(
			'2:59:00.00000–2:59:00.00004',
		);
		// A list's regions are read to the tenth however long they are; a frame-counted film's never past its frames.
		expect(formatClockRange(5, 25, 1 / 16_000, 1)).toBe('0:05.0–0:25.0');
		expect(formatClockRange(5, 25, 1, 1)).toBe('0:05–0:25');
	});
});

describe('the scrubber', () => {
	// Its positions are a fixed number over any length, so an hour costs the slider what six seconds do.
	it.each([
		{ length: 6, middle: 3 },
		{ length: 3600, middle: 1800 },
	])(
		'maps its ends and middle to the start, the middle and the end of $length s',
		({ length, middle }) => {
			expect([0, SCRUB_STEPS / 2, SCRUB_STEPS].map((p) => scrubTime(p, length))).toEqual([
				0,
				middle,
				length,
			]);
			expect([0, middle, length].map((t) => scrubPosition(t, length))).toEqual([
				0,
				SCRUB_STEPS / 2,
				SCRUB_STEPS,
			]);
		},
	);

	it('holds a time past either end, or a length not yet known, at the ends', () => {
		expect([scrubPosition(-1, 60), scrubPosition(61, 60), scrubPosition(5, 0)]).toEqual([
			0,
			SCRUB_STEPS,
			0,
		]);
	});
});

describe('formatFrameClock', () => {
	it('reads the frame whose span holds the moment, its clock at the frame’s start to the hundredth, at 25 fps and at 30000/1001', () => {
		expect(formatFrameClock(2170.8, 25)).toEqual({ clock: '36:10.80', frame: 54270 });
		expect(formatFrameClock(2170.86, 25)).toEqual({ clock: '36:10.84', frame: 54271 });
		expect(formatFrameClock(600, 30000 / 1001)).toEqual({ clock: '10:00.00', frame: 17982 });
	});
	it('at the end of a film reads its last frame, a hair of a millisecond and a sound’s padding past it too', () => {
		const last = { clock: '0:01.97', frame: 59 };
		expect([2, 1.9995, 2.02].map((length) => formatFrameClock(length, 30, length))).toEqual([
			last,
			last,
			last,
		]);
	});
	it('carries a rounding into the seconds and from an hour on reads hours', () => {
		expect(formatFrameClock(59.996, 25)).toEqual({ clock: '0:59.96', frame: 1499 });
		expect(formatFrameClock(5.996, 0)).toEqual({ clock: '0:06.00', frame: 0 });
		expect(formatFrameClock(3725.5, 25)).toEqual({ clock: '1:02:05.48', frame: 93137 });
	});
});

describe('a recording’s length', () => {
	it('is the longer of the element’s and the waveform’s, so a stream that starts late is not cut short', () => {
		// Measured in Chromium 159: an MP4 whose sound starts 2 s in, 3 s of it, says 3.03 s and plays to 4.99 s; its
		// waveform answer says 5.008 s.
		expect(mediaLength(3.03, { duration: 5.008 })).toBe(5.008);
		expect(mediaLength(6, { duration: 5.008 })).toBe(6);
	});

	it('is the one it has while the other is unknown, and 0 while neither is known', () => {
		expect(mediaLength(Number.NaN, { duration: 5 })).toBe(5);
		expect(mediaLength(0, { duration: 5 })).toBe(5);
		expect(mediaLength(4, null)).toBe(4);
		expect(mediaLength(Number.NaN, null)).toBe(0);
	});

	it('takes no length that is not one: an endless stream’s, a negative one or none', () => {
		expect(mediaLength(Number.POSITIVE_INFINITY, { duration: 5 })).toBe(5);
		expect(mediaLength(Number.POSITIVE_INFINITY, null)).toBe(0);
		expect(mediaLength(-1, { duration: -2 })).toBe(0);
		expect(mediaLength(3, { duration: Number.NaN })).toBe(3);
	});
});
