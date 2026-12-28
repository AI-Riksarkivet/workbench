import { expect, it } from 'vitest';
import { noHitsOf, noRowsOf } from './nothing-found.ts';

it.each([
	[
		'by words, with vectors and a filter',
		{ q: 'oak', mode: 'fts' },
		{ meaning: true, narrowed: true, untitled: true },
		'Keyword reads the text, not the titles. Try Vector, which matches by meaning. Or try a fuzzy match style, under More, Settings. Or try removing a filter.',
	],
	[
		'by words, fuzzily, with nothing else to try',
		{ q: 'oak', mode: 'fts', fuzziness: 2 },
		{ meaning: false, narrowed: false, untitled: false },
		null,
	],
	[
		'by meaning',
		{ q: 'oak', mode: 'semantic' },
		{ meaning: true, narrowed: true, untitled: true },
		'Try removing a filter.',
	],
	[
		'of a topic with a filter and no words',
		{ q: '', mode: 'fts' },
		{ meaning: true, narrowed: true, untitled: true },
		'Try removing a filter.',
	],
] as const)(
	'a search %s names only the other ways this dataset offers',
	(_, spec, offers, next) => {
		expect(noHitsOf(spec, offers)).toEqual({ title: 'No results', next });
	},
);

it('a selection whose rows were not all looked for is not said to have none', () => {
	const cut = { detail: 'Not all were found: the dataset names no text of its rows.' };
	expect(noRowsOf({ of: 'graph', found: 0, cut }).next).toBe(cut.detail);
	expect(noRowsOf({ of: 'graph', found: 4, cut }).next).toBe(
		'None of the 4 rows meets the filters.',
	);
});
