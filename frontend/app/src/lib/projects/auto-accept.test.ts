import { describe, expect, it } from 'vitest';

import { autoMark, percent } from './auto-accept.ts';

describe('automatic acceptance', () => {
	it.each([
		[null, '—'],
		[0, '0 %'],
		[0.01, '1 %'],
		[0.125, '12.5 %'],
		[1, '100 %'],
	])('words the share %s as %s', (share, said) => {
		expect(percent(share)).toBe(said);
	});

	it.each([
		[null, null],
		[{ checked: false, check: null }, 'accepted by model'],
		[{ checked: true, check: null }, 'check of an automatic acceptance'],
		[{ checked: true, check: { overturned: false } }, 'automatic acceptance upheld'],
		[{ checked: true, check: { overturned: true } }, 'automatic acceptance overturned'],
		[{ checked: false, check: null, closed_at: '2026-12-03T10:00:00Z' }, null],
	])('marks an item accepted as %j with %s', (acceptance, said) => {
		expect(autoMark(acceptance)).toBe(said);
	});
});
