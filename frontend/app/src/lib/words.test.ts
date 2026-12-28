import { describe, expect, it } from 'vitest';
import { counted } from './words.ts';

describe('a count in words', () => {
	it.each([
		[0, 'row', undefined, '0 rows'],
		[1, 'row', undefined, '1 row'],
		[12430, 'row', undefined, '12,430 rows'],
		[2, 'match', 'matches', '2 matches'],
	])('%d of %s reads %j', (n, one, other, text) => {
		expect(counted(n, one, other)).toBe(text);
	});
});
