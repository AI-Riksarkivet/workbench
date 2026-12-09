import { describe, expect, it } from 'vitest';
import { declaredBase, nearestUnit, rebase, secondsOf, unitAt, unitMiddle } from './time-base.ts';

const film = { num: 1, den: 25 };
const ntsc = { num: 1001, den: 30000 };
const micro = { num: 1, den: 1_000_000 };

describe('a time base', () => {
	it('names the frame a presented start is, where a float or a rounded clock holds it a hair before that start', () => {
		// Frame 29 of a 25 fps film starts at 1.16 s, which a double multiplies back to 28.999999999999996.
		expect([unitAt(1.16, film), nearestUnit(1.16, film)]).toEqual([28, 29]);
		// Frame 17,981 of an NTSC film starts at 599.966033… s; a WebM clock in milliseconds says 599.966 s.
		expect([unitAt(599.966, ntsc), nearestUnit(599.966, ntsc)]).toEqual([17_980, 17_981]);
		// Frame 17,982 starts at 599.9994 s, so 600 s is 0.018 of a frame into it: the element's clock there is that frame.
		expect(unitAt(600, ntsc)).toBe(17_982);
		// A step lands on a frame's middle, which reads back as that frame.
		expect(unitAt(unitMiddle(17_983, ntsc), ntsc)).toBe(17_983);
		expect(nearestUnit(secondsOf(269_999, film), film)).toBe(269_999);
	});

	it('reads a row kept in microseconds as the frame whose start is nearest, not the one its moment falls in', () => {
		// Frame 269,999 at 25 fps, migrated from float32 seconds: 10,799,959,961 µs, a thousandth of a frame before it.
		expect(rebase(10_799_959_961, micro, film)).toBe(269_999);
		// Frame 17,981's start to the microsecond, 599,966,033 µs, is just below 599.96603333… s.
		expect(rebase(599_966_033, micro, ntsc)).toBe(17_981);
		expect(rebase(1_320_000, micro, film)).toBe(33);
	});

	it('takes the base the rows name, and none from metadata that names no length', () => {
		expect(declaredBase(new Map([['time_base', '1001/30000']]))).toEqual(ntsc);
		expect(declaredBase(new Map([['time_base', '0/25']]))).toBeNull();
		expect(declaredBase(new Map())).toBeNull();
	});
});
