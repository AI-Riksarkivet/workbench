import { describe, expect, it } from 'vitest';
import type { Asked } from '#lib/api/query.api.ts';
import { MOST_SAVED, overfull, savedOf, withQuery, type SavedQuery } from './saved.ts';

const query = (name: string, text = 'SELECT 1'): SavedQuery => ({
	name,
	asked: { language: 'sql', text, parameters: { most: { type: 'integer', value: '5' } } },
});

describe('the queries a view holds', () => {
	it('stand the newest first, one of the same name in the place of the other, and one put back where it stood', () => {
		const held = withQuery([query('ages'), query('ships')], query('towns'));

		expect(held.map(({ name }) => name)).toEqual(['towns', 'ages', 'ships']);
		expect(withQuery(held, query('ages', 'SELECT 2'))).toEqual([
			query('ages', 'SELECT 2'),
			query('towns'),
			query('ships'),
		]);
		expect(withQuery(held, query('ages'), 1)).toEqual(held);
	});

	it.each([
		['its text', { text: 'a'.repeat(10_001) }, 'the query is longer than 10,000 characters'],
		[
			'a value of it',
			{ parameters: { who: { type: 'text', value: 'a'.repeat(1_001) } } },
			'the value of $who is longer than 1,000 characters',
		],
		[
			'the name of one',
			{ parameters: { [`w${'h'.repeat(64)}`]: { type: 'text', value: 'Ada' } } },
			'the name $whhhhhhhhhhhhhhhhhhh… is longer than 64 characters',
		],
		[
			'how many it waits for',
			{
				parameters: Object.fromEntries(
					Array.from({ length: 33 }, (_, i) => [`v${i}`, { type: 'integer', value: '1' }]),
				),
			},
			'the query waits for more than 32 values',
		],
	] as [string, Partial<Asked>, string][])(
		'hold none that is too large to be read again, named by the bound that is past: %s',
		(_what, over, words) => {
			const large = { name: 'large', asked: { ...query('large').asked, ...over } };

			expect(overfull([query('ages'), large])).toBe(words);
			expect(savedOf([query('ages'), large])).toBeNull();
		},
	);

	it('are bounded in number and in size, a letter outside ASCII counted as the annotator writes it', () => {
		const many = Array.from({ length: MOST_SAVED }, (_, i) => query(`query ${i}`));
		expect(overfull(many)).toBeNull();
		expect(overfull([...many, query('one more')])).toBe('a view holds at most 20 queries');

		const letters = [query('long', 'a'.repeat(9_000))];
		expect(overfull(letters)).toBeNull();
		expect(overfull([query('long', 'å'.repeat(9_000))])).toBe(
			'a view holds at most 32 KB of queries',
		);
	});

	it('are read as they were kept, none where a view holds none, and not at all where one is no query', () => {
		const ships = { ...query('').asked, parameters: { नाम: { type: 'text', value: 'Ada' } } };
		const held = [query('ages'), { name: 'ships', asked: ships }];

		expect(savedOf(JSON.parse(JSON.stringify(held)))).toEqual(held);
		expect(savedOf(undefined)).toEqual([]);
		expect(savedOf([held[0], { name: 'ships' }])).toBeNull();
		expect(savedOf([{ ...held[0], name: ' ' }])).toBeNull();
		expect(savedOf('ages')).toBeNull();
	});
});
