import { describe, expect, it } from 'vitest';
import type { Asked } from '#lib/api/query.api.ts';
import { MOST_KEPT, MOST_PAST, pastOf, sameQuery, withRun, type PastQuery } from './history.ts';

const asked = (text: string, values: Record<string, string> = {}): Asked => ({
	language: 'cypher',
	text,
	parameters: Object.fromEntries(
		Object.entries(values).map(([name, value]) => [name, { type: 'text', value }]),
	),
});
const ran = (query: Asked, at = 0): PastQuery => ({
	asked: query,
	at,
	ended: 'answered',
	ms: 12,
	rows: 3,
});
const texts = (past: readonly PastQuery[]): string[] => past.map((run) => run.asked.text);

describe('the queries a person ran', () => {
	it('stand the newest first, each query once with its last run', () => {
		const past = ['one', 'two', 'three'].reduce<PastQuery[]>(
			(kept, text, at) => withRun(kept, ran(asked(text), at)),
			[],
		);

		expect(texts(past)).toEqual(['three', 'two', 'one']);
		const again = withRun(past, ran(asked('one'), 9));
		expect(again.map((run) => [run.asked.text, run.at])).toEqual([
			['one', 9],
			['three', 2],
			['two', 1],
		]);
	});

	it('are told apart by their values, whatever the case of a name', () => {
		expect(sameQuery(asked('a $who', { who: 'Ada' }), asked('a $who', { WHO: 'Ada' }))).toBe(true);
		expect(sameQuery(asked('a $who', { who: 'Ada' }), asked('a $who', { who: 'Bo' }))).toBe(false);
		expect(sameQuery(asked('a'), { ...asked('a'), language: 'sql' })).toBe(false);
	});

	it('are kept within a number and a size, one too long for it left out alone', () => {
		const many = Array.from({ length: MOST_PAST + 5 }, (_, i) => ran(asked(`query ${i}`), i));
		const past = many.reduce<PastQuery[]>((kept, run) => withRun(kept, run), []);
		expect(past).toHaveLength(MOST_PAST);
		expect(texts(past)[0]).toBe(`query ${MOST_PAST + 4}`);

		const long = ran(asked('x'.repeat(9_000)));
		const longs = ['a', 'b', 'c', 'd'].reduce<PastQuery[]>(
			(kept, letter) => withRun(kept, { ...long, asked: asked(letter + long.asked.text) }),
			past,
		);
		expect(
			texts(longs)
				.slice(0, 3)
				.map((text) => text[0]),
		).toEqual(['d', 'c', 'b']);
		expect(texts(longs)).toContain(`query ${MOST_PAST + 4}`);
		expect(JSON.stringify(longs).length).toBeLessThan(MOST_KEPT + 100);

		const values = Object.fromEntries(
			Array.from({ length: 32 }, (_, i) => [`name${i}`, '"'.repeat(1_000)]),
		);
		expect(texts(withRun(past, ran(asked('too long', values))))).toEqual(texts(past));
	});

	it('are read as they were kept, and what is no past query is left out', () => {
		const past = [ran(asked('a $who', { who: 'Ada' }), 5), ran(asked('b'), 4)];

		expect(pastOf(JSON.parse(JSON.stringify(past)))).toEqual(past);
		expect(pastOf([past[0], { asked: 'b' }, null, { ...past[1], ended: 'lost' }])).toEqual([
			past[0],
		]);
		expect([null, {}, 'text', undefined].map((kept) => pastOf(kept))).toEqual([[], [], [], []]);
	});
});
