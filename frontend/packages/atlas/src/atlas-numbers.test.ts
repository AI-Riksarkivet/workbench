import { expect, test } from 'vitest';
import { numberWords } from './atlas-numbers.ts';

test.each([
	['years', 1890, 2020, ['1890', '2020']],
	['seconds', 1.0625, 400, ['1', '400']],
	['large numbers', 1_250_000, 98_000_000, ['1.25M', '98M']],
	['large ones close together', 1_700_000_000, 1_700_086_400, ['1,700,000,000', '1,700,086,400']],
	['tiny numbers', 0.0000012, 0.00009, ['1.2E-6', '9E-5']],
])('%s are said short, and two steps apart as two', (_, low, high, said) => {
	const step = (high - low) / 32;
	const words = numberWords(step, high);
	expect([words(low), words(high)]).toEqual(said);
	const all = Array.from({ length: 33 }, (__, i) => words(low + i * step));
	expect(new Set(all).size).toBe(33);
});
