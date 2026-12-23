import { describe, expect, it } from 'vitest';
import { wordsOf } from './words.ts';

describe('the words of a statement', () => {
	it('stand where they do in the text, each quoted name without its quotes, a member told from a word of its own', () => {
		const text = 'MATCH (a:`full ``name`) RETURN a.end';

		const words = wordsOf(text, 'cypher');

		expect(words.map(({ start, end }) => text.slice(start, end)).join(' ')).toBe(
			'MATCH ( a : `full ``name` ) RETURN a . end',
		);
		expect(words.filter(({ kind }) => kind !== 'mark').map((w) => [w.text, w.member])).toEqual([
			['MATCH', false],
			['a', false],
			['full `name', false],
			['RETURN', false],
			['a', false],
			['end', true],
		]);
	});
});
