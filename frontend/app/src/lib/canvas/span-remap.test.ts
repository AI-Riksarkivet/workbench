/**
 * Span offsets FOLLOW the text they annotate (§8d.1). Before this existed, correcting one typo
 * at the start of a line silently re-pointed every entity after it at the wrong characters —
 * annotations corrupted by the act of improving the data they annotate.
 */

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { editedRegions, remapSpans } from './span-remap.ts';
import { pointLength } from '#lib/labels/codepoints.ts';

/** The gate's inputs are the same on every run. */
const RUNS = { seed: 20_261_220, numRuns: 300 };

const textOf = (characters: string[], maxLength = 12) =>
	fc.string({ unit: fc.constantFrom(...characters), maxLength });
/** Three alphabets no two of which share a character, astral ones among them: the words a span marks, and the text
 *  before and after it, so no diff can take one for another. */
const MARKED = ['A', 'B', '𝔄', '𝔅'];
const BEFORE = ['a', 'b', ' ', '😀'];
const AFTER = ['x', 'y', '.', '🙂'];

// 'Gustaf Eriksson Vasa reste till Dalarna' — span 'Vasa' at [16, 20), 'Dalarna' at [32, 39).
const TEXT = 'Gustaf Eriksson Vasa reste till Dalarna';

describe('editedRegions', () => {
	it('recovers each replaced region, and none for equal strings', () => {
		// 'Eriksson' → 'Erikson': one char deleted inside.
		expect(editedRegions(TEXT, TEXT.replace('Eriksson', 'Erikson'))).toEqual([
			{ from: 12, toOld: 13, delta: -1 },
		]);
		expect(editedRegions(TEXT, TEXT)).toEqual([]);
	});
});

describe('remapSpans', () => {
	const SPANS = [
		{ index: 1, start: 16, end: 20 }, // 'Vasa'
		{ index: 2, start: 32, end: 39 }, // 'Dalarna'
	];

	it('an edit INSIDE a span stretches the span with its text', () => {
		// 'Dalarna' → 'Dalecarlia' (+3): the span grows, start pinned.
		const edited = TEXT.replace('Dalarna', 'Dalecarlia');
		const [, dalarna] = remapSpans(TEXT, edited, SPANS);
		expect(dalarna).toEqual({ index: 2, start: 32, end: 42 });
	});

	it('a line corrected at once, words moved, keeps each span on the words it marked', () => {
		// 'Vasa' moves behind a new opening, and the ending is rewritten: two regions, one before both spans.
		const moved = 'Kung Gustaf Eriksson Vasa reste till Dalarna år 1520';
		expect(remapSpans(TEXT, moved, SPANS)).toEqual([
			{ index: 1, start: 21, end: 25 },
			{ index: 2, start: 37, end: 44 },
		]);
	});

	it('a span whose every word is deleted is dropped, not kept empty', () => {
		const gone = TEXT.replace('Vasa', '');
		expect(remapSpans(TEXT, gone, SPANS)[0]).toEqual({ index: 1, start: null, end: null });
	});

	it('a span whose anchored text is PARTIALLY edited away is dropped, never guessed', () => {
		// Delete 'Vasa reste' — the Vasa span's text is gone; Dalarna shifts.
		const cut = TEXT.replace('Vasa reste till ', '');
		const [vasa, dalarna] = remapSpans(TEXT, cut, SPANS);
		expect(vasa).toEqual({ index: 1, start: null, end: null });
		expect(dalarna).toEqual({ index: 2, start: 16, end: 23 });
	});

	it('keeps every span it keeps within the new text, whatever the edit', async () => {
		const text = textOf(['a', 'b', ' ', '𝔄', '😀'], 16);
		// Each a range of at least one code point of the old text.
		const spans = (old: string) =>
			fc.array(
				fc
					.nat(Math.max(0, pointLength(old) - 1))
					.chain((start) =>
						fc.integer({ min: start + 1, max: pointLength(old) }).map((end) => ({ start, end })),
					),
				{ maxLength: pointLength(old) === 0 ? 0 : 4 },
			);
		await fc.assert(
			fc.property(
				text.chain((old) => fc.tuple(fc.constant(old), text, spans(old))),
				([old, edited, ranges]) => {
					const indexed = ranges.map((range, index) => ({ index, ...range }));
					const remapped = remapSpans(old, edited, indexed);
					expect(remapped.map((span) => span.index)).toEqual(indexed.map((span) => span.index));
					for (const { start, end } of remapped) {
						if (start === null || end === null) expect([start, end]).toEqual([null, null]);
						else {
							expect(start).toBeGreaterThanOrEqual(0);
							expect(end).toBeGreaterThan(start);
							expect(end).toBeLessThanOrEqual(pointLength(edited));
						}
					}
				},
			),
			RUNS,
		);
	});

	it('keeps a span on the words it marked through any edit of the text around it', async () => {
		await fc.assert(
			fc.property(
				textOf(BEFORE),
				textOf(MARKED).filter((marked) => marked !== ''),
				textOf(AFTER),
				textOf(BEFORE),
				textOf(AFTER),
				(before, marked, after, newBefore, newAfter) => {
					const start = pointLength(before);
					const edited = newBefore + marked + newAfter;
					const [span] = remapSpans(before + marked + after, edited, [
						{ index: 0, start, end: start + pointLength(marked) },
					]);
					// Where the marked words now stand, so the span covers them and nothing else.
					expect(span).toEqual({
						index: 0,
						start: pointLength(newBefore),
						end: pointLength(newBefore) + pointLength(marked),
					});
				},
			),
			RUNS,
		);
	});
});
