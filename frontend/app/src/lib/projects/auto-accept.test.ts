import { describe, expect, it } from 'vitest';

import { autoAcceptChange, autoMark, percent } from './auto-accept.ts';

const STORED = { enabled: false, threshold: 0.95, sample_rate: 0.01, set_by: null, set_at: null };

describe('automatic acceptance', () => {
	it('sends the setting whole when any part of it changed, and nothing when none did', () => {
		expect(autoAcceptChange(STORED, { enabled: false, threshold: 0.95, sample_rate: 0.01 })).toBe(
			null,
		);
		expect(autoAcceptChange(STORED, { enabled: true, threshold: 0.95, sample_rate: 0.01 })).toEqual(
			{ enabled: true, threshold: 0.95, sample_rate: 0.01 },
		);
	});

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
