import { expect, it } from 'vitest';
import { pastTitle } from './utils.ts';

it('what a caption says past the title it begins with is told, and all of any other', () => {
	expect(pastTitle('Letters 1663 · page 1', 'Letters 1663')).toBe('page 1');
	expect(pastTitle('Letters 1663', 'Letters 1663')).toBe('');
	expect(pastTitle('Letters 1663b, page 1', 'Letters 1663')).toBe('Letters 1663b, page 1');
	expect(pastTitle('Harbour, page 1', 'Letters 1663')).toBe('Harbour, page 1');
	expect(pastTitle('Harbour, page 1', '')).toBe('Harbour, page 1');
});
