import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
	declaredBase,
	nearestUnit,
	rebase,
	secondsOf,
	unitAt,
	unitMiddle,
	type TimeBase,
} from './time-base.ts';

/** The gate's inputs are the same on every run. */
const RUNS = { seed: 20_261_220, numRuns: 300 };
const INT32_MAX = 2 ** 31 - 1;
/** The longest unit number a float's seconds are read back from exactly here: 2^40 samples is 265 days at 48 kHz, and a
 *  double's rounding at that size is a thousandth of a unit, far from the half that would name the next. */
const LONGEST = 2 ** 40;

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
const lowest = ([num, den]: [number, number]): TimeBase => {
	const d = gcd(num, den);
	return { num: num / d, den: den / d };
};
const term = fc.integer({ min: 1, max: INT32_MAX });
const base = fc.tuple(term, term).map(lowest);
const unit = fc.integer({ min: 0, max: LONGEST });

const film = { num: 1, den: 25 };
const ntsc = { num: 1001, den: 30000 };
const micro = { num: 1, den: 1_000_000 };

describe('a time base', () => {
	it('names the frame a presented start is, where a float or a rounded clock holds it a hair before that start', () => {
		// Frame 29 of a 25 fps film starts at 1.16 s, which a double multiplies back to 28.999999999999996.
		expect([unitAt(1.16, film), nearestUnit(1.16, film)]).toEqual([29, 29]);
		// Sent to sample 127,007 of 16 kHz (7.9379375 s), an element reads 7.937937 s; a microsecond less is the sample before.
		const speech = { num: 1, den: 16_000 };
		expect([unitAt(7.937937, speech), unitAt(7.937936, speech)]).toEqual([127_007, 127_006]);
		// Frame 17,981 of an NTSC film starts at 599.966033… s; a WebM clock in milliseconds says 599.966 s.
		expect([unitAt(599.966, ntsc), nearestUnit(599.966, ntsc)]).toEqual([17_980, 17_981]);
		// Frame 17,982 starts at 599.9994 s, so 600 s is 0.018 of a frame into it: the element's clock there is that frame.
		expect(unitAt(600, ntsc)).toBe(17_982);
		// A step lands on a frame's middle, which reads back as that frame.
		expect(unitAt(unitMiddle(17_983, ntsc), ntsc)).toBe(17_983);
		expect(nearestUnit(secondsOf(269_999, film), film)).toBe(269_999);
	});

	it('takes the base the rows name, and none from metadata that names no length', () => {
		expect(declaredBase(new Map([['time_base', '1001/30000']]))).toEqual(ntsc);
		expect(declaredBase(new Map([['time_base', '0/25']]))).toBeNull();
		expect(declaredBase(new Map())).toBeNull();
	});

	it('reads every unit back from the seconds it is drawn and sought at, and from a base that divides it', async () => {
		await fc.assert(
			fc.property(base, unit, fc.integer({ min: 1, max: 1_000_000 }), (b, u, finer) => {
				const fine = lowest([b.num, b.den * finer]);
				const there = rebase(u, b, fine);
				fc.pre(Number.isSafeInteger(u * finer));
				expect([
					unitAt(unitMiddle(u, b), b),
					nearestUnit(secondsOf(u, b), b),
					there,
					rebase(there, fine, b),
				]).toEqual([u, u, u * finer, u]);
			}),
			RUNS,
		);
	});

	it('keeps two times in order, and moves a time to the unit whose start is nearest', async () => {
		await fc.assert(
			fc.property(base, base, unit, unit, (from, to, a, b) => {
				const [earlier, later] = a <= b ? [a, b] : [b, a];
				const moved = rebase(earlier, from, to);
				fc.pre(Number.isSafeInteger(rebase(later, from, to)));
				// In whole numbers: twice the distance from the moment to the start it moved to, over both bases'
				// denominators, lies in (-one unit of `to`, one unit of `to`].
				const off =
					2n *
					(BigInt(moved) * BigInt(to.num) * BigInt(from.den) -
						BigInt(earlier) * BigInt(from.num) * BigInt(to.den));
				const unitOfTo = BigInt(to.num) * BigInt(from.den);
				expect(off).toBeGreaterThan(-unitOfTo);
				expect(off).toBeLessThanOrEqual(unitOfTo);
				expect(moved).toBeLessThanOrEqual(rebase(later, from, to));
				expect(secondsOf(earlier, from)).toBeLessThanOrEqual(secondsOf(later, from));
			}),
			{
				...RUNS,
				// Frame 269,999 of a 25 fps film migrated from float32 seconds: 10,799,959,961 µs, a thousandth of a
				// frame before its start; and frame 17,981 of an NTSC film to the microsecond, just below its start.
				examples: [
					[micro, film, 10_799_959_961, 10_799_959_961],
					[micro, ntsc, 599_966_033, 599_966_033],
				],
			},
		);
	});
});
