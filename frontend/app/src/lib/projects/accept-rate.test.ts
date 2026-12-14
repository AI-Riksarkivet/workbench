import { describe, expect, it } from 'vitest';

import { acceptRate } from './accept-rate.ts';

describe("a person's accept rate", () => {
	it.each([
		[{ submitted: 0, accepted: 0, changes_requested: 0 }, '—'],
		[{ submitted: 3, accepted: 0, changes_requested: 0 }, '—'],
		[{ submitted: 3, accepted: 0, changes_requested: 2 }, '0%'],
		[{ submitted: 4, accepted: 1, changes_requested: 1 }, '50%'],
		[{ submitted: 3, accepted: 2, changes_requested: 1 }, '67%'],
	])('reads %o as %s', (row, said) => {
		expect(acceptRate(row)).toBe(said);
	});
});
