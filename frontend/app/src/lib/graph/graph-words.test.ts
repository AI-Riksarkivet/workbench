import { describe, expect, it } from 'vitest';
import { relationName, told, unshownCut } from './graph-words.ts';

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

it('what expanding nodes left out is one count in the footer, and each node with its own in its tooltip', () => {
	expect(unshownCut([])).toBeNull();
	expect(
		unshownCut([
			{ name: 'The harbour', more: 1_042 },
			{ name: 'The fleet', more: 1 },
		]),
	).toEqual({
		text: '1,043 neighbours not shown',
		detail:
			'Expanding a node adds the most related to it: 1,042 more relate to The harbour, 1 more relates to The fleet.',
	});
});

describe('told', () => {
	it('leaves out a saying that only puts the relationship and its two ends in a sentence', () => {
		const ends = { from: 'Gåtorps nämnd', to: 'Bevärvik' };
		expect(told('BASED_IN', 'Gåtorps nämnd was based in Bevärvik.', ends)).toEqual({
			relation: 'based in',
			said: [],
		});
		// The other way round, or with a word of its own, it says what the line above it does not.
		const more = [
			'Bevärvik was based in Gåtorps nämnd.',
			'Gåtorps nämnd was never based in Bevärvik.',
		];
		expect(told('BASED_IN', more.join('\n'), ends).said).toEqual(more);
		// Of several relationships, each saying that repeats one of those named.
		const both = 'Gåtorps nämnd was based in Bevärvik.\nGåtorps nämnd met Bevärvik.';
		expect(told('BASED_IN\nMET', both, ends)).toEqual({ relation: 'based in, met', said: [] });
	});

	it.each([
		['OWNED', 'A was owned by B.'],
		['OWNED_BY', 'A owned B.'],
		['HAS_PART', 'A is a part of B.'],
		['MEMBER_OF', 'A has a member B.'],
	])('keeps what says the opposite of the arrow: %s, “%s”', (kind, saying) => {
		expect(told(kind, saying, { from: 'A', to: 'B' }).said).toEqual([saying]);
	});
});
