import { describe, expect, it } from 'vitest';
import { matching } from './palette.ts';

const places = [
	{ name: 'Letters', detail: 'lake~acme$records$letters' },
	{ name: 'Corpus', detail: 'lake~acme$corpus' },
	{ name: 'Court rolls', detail: 'lake~riket$court_rolls' },
	{ name: 'Old corpus', detail: 'lake~acme$old_corpus' },
];
const names = (term: string) => matching(places, term).map((p) => p.name);

describe('what the palette lists for a term', () => {
	it('keeps the places holding every word, a name that starts with the term first', () => {
		expect(names('cor')).toEqual(['Corpus', 'Letters', 'Old corpus']);
		expect(names('ROLLS riket')).toEqual(['Court rolls']);
		expect(names('acme$old')).toEqual(['Old corpus']);
	});

	it('keeps all of them, as they are, for none', () => {
		expect(names('  ')).toEqual(['Letters', 'Corpus', 'Court rolls', 'Old corpus']);
	});
});
