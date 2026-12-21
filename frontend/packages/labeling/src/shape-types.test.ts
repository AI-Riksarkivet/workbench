import { describe, expect, it } from 'vitest';

import { shapeTypeLabel } from './shape-types';

describe('shapeTypeLabel', () => {
	it('names a kind of the vocabulary as the canvas tool that draws it', () => {
		expect(shapeTypeLabel('bbox')).toBe('Rectangle');
	});

	it('shows a wire id the vocabulary does not know as itself', () => {
		expect(shapeTypeLabel('ellipse')).toBe('ellipse');
	});
});
