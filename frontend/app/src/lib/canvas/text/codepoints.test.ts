/**
 * A span's offsets are code points and the browser's strings count UTF-16 units: an offset crosses between the two
 * exactly, on text with characters outside the Basic Multilingual Plane, and a unit inside a surrogate pair is read as
 * its character's start.
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { pointLength, pointSlice, toPoints, toUnits } from './codepoints.ts';

/** The gate's inputs are the same on every run. */
const RUNS = { seed: 20_261_220, numRuns: 300 };

/** Text with astral characters (a fraktur initial, an emoji) often, among any others. */
const astralText = fc.string({
	unit: fc.oneof(
		fc.constantFrom('a', ' ', 'é', '\u0301', '𝔄', '😀'),
		fc.string({ unit: 'binary', minLength: 1, maxLength: 1 }),
	),
	maxLength: 24,
});

describe('a code point offset', () => {
	it('is the UTF-16 offset of the characters before it, and reads back as itself', async () => {
		await fc.assert(
			fc.property(astralText, fc.nat(30), (text, n) => {
				const characters = Array.from(text);
				const points = Math.min(n, characters.length);
				const units = toUnits(text, points);
				expect([units, toPoints(text, units), pointLength(text)]).toEqual([
					characters.slice(0, points).join('').length,
					points,
					characters.length,
				]);
				expect(pointSlice(text, 0, points) + pointSlice(text, points, characters.length)).toBe(
					text,
				);
			}),
			RUNS,
		);
	});

	it('reads a UTF-16 offset inside a surrogate pair as its character’s start, and any other as itself', async () => {
		await fc.assert(
			fc.property(astralText, fc.nat(60), (text, n) => {
				const units = Math.min(n, text.length);
				const back = toUnits(text, toPoints(text, units));
				const insidePair = /[\uD800-\uDBFF]/.test(text.charAt(units - 1)) && units < text.length;
				expect(back).toBe(insidePair ? units - 1 : units);
			}),
			RUNS,
		);
	});
});
