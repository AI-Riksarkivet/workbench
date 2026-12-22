import { describe, expect, it } from 'vitest';
import { wholeLines } from './legend-fold.ts';

// What a graph's legend shows of its entries on two whole lines, and what it folds behind a count.

const at = (room: number) => ({ room, more: 40, gap: 2, lines: 2 });

describe('a legend on whole lines', () => {
	it.each([
		['every entry, where they stand on two lines', [50, 50, 50, 50], 102, 4],
		[
			'one fewer than fit, where the count needs its place on the last line',
			[50, 50, 50, 50, 50],
			102,
			3,
		],
		[
			'the entries beside the count, where the last line has room for both',
			[50, 20, 30, 30, 30],
			90,
			3,
		],
		['the first, where not even one line holds it', [300, 300, 300], 100, 1],
	])('shows %s', (_what, widths, room, shown) => {
		expect(wholeLines(widths, at(room))).toBe(shown);
	});

	it('keeps the count’s place where more follow than it was given', () => {
		expect(wholeLines([50, 50, 50, 50], { ...at(102), past: true })).toBe(3);
	});
});
