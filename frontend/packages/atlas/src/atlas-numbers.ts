/** Points coloured by a number: its range, and a colour along it. */
import { interpolateViridis } from 'd3-scale-chromatic';
import { hexToRgb, type Rgb } from './atlas-colors.ts';

export interface Range {
	lo: number;
	hi: number;
}

/** The least and the greatest of `values` that are finite; null where none is. */
export function numberRange(values: Float32Array | undefined): Range | null {
	let lo = Infinity;
	let hi = -Infinity;
	for (const v of values ?? []) {
		if (!Number.isFinite(v)) continue;
		lo = Math.min(lo, v);
		hi = Math.max(hi, v);
	}
	return Number.isFinite(lo) ? { lo, hi } : null;
}

/** Numbers up to `largest` in words, two that lie `step` apart told from each other: huge and tiny ones in few digits. */
export function numberWords(step: number, largest: number): (value: number) => string {
	const apart = step > 0 ? step : largest / 1e5 || 1;
	const told = Math.ceil(Math.log10(largest / apart)) + 1;
	const notation = largest >= 1e6 ? 'compact' : largest > 0 && largest < 1e-3 ? 'scientific' : null;
	const format = new Intl.NumberFormat(
		undefined,
		notation !== null && told <= 6
			? { notation, maximumSignificantDigits: Math.max(3, told) }
			: {
					maximumFractionDigits: Math.max(0, Math.min(12, 1 - Math.floor(Math.log10(apart)))),
					// A year is read as one, with no separator.
					useGrouping: 'min2',
				},
	);
	return (value) => format.format(value);
}

/** The colour of a number of `range`, a scale read the same in light and dark; null for one that is not finite. */
export function numberColours(range: Range | null): (value: number) => Rgb | null {
	const { lo, hi } = range ?? { lo: 0, hi: 1 };
	const span = hi - lo || 1;
	return (value) =>
		Number.isFinite(value) ? hexToRgb(interpolateViridis((value - lo) / span)) : null;
}

/** The scale itself, for a legend. */
export const SCALE = `linear-gradient(to right, ${[0, 0.5, 1].map((at) => interpolateViridis(at)).join(', ')})`;
