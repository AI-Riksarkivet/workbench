import { describe, expect, it } from 'vitest';
import { relationName } from './graph-words.ts';

describe('what relates two nodes is called', () => {
	it('by its type as words, else by a description short enough to be one', () => {
		expect(relationName('PART_OF', 'A is a part of B.')).toBe('part of');
		expect(relationName('', 'works at')).toBe('works at');
		const sentence = 'A long sentence that describes how the two of them came to meet.';
		expect(relationName('', sentence)).toBe('');
		// An extraction with no word for it: the line itself says that the two are related.
		expect(relationName('RELATIONSHIP', sentence)).toBe('');
	});

	it('by each kind there is once, three of them at most, and by nothing where they say several things and are of no kind', () => {
		expect(relationName('SAILED_TO\nRELATIONSHIP\nsailed to\nMET', 'well\nbadly')).toBe(
			'sailed to, met',
		);
		expect(relationName('SAILED_TO\nMET\nOWNS\nOWES', '')).toBe('sailed to, met, owns and more');
		expect(relationName('RELATIONSHIP', 'well\nbadly')).toBe('');
	});
});
