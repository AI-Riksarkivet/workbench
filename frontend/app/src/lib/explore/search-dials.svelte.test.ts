import { expect, it } from 'vitest';
import { SearchDials } from './search-dials.svelte.ts';

it('a new search keeps the filters of the one before it', () => {
	const filters = [{ column: 'year', op: 'gt' as const, value: '1850' }];
	const spec = { q: 'harbour', mode: 'fts' as const, filters };
	const dials = new SearchDials(spec);
	dials.q = 'ships';
	expect(dials.build(spec, null)).toMatchObject({ q: 'ships', filters });
});

it('Help says what a search with a picture runs, whichever mode is chosen', () => {
	const image = new File([], 'ship.png', { type: 'image/png' });
	const dials = new SearchDials({ q: '', mode: 'fts', image });
	const runs = () => [dials.build({ q: '' }, null).mode, dials.summary.split(':')[0]];
	const alone = runs();
	dials.q = 'ships';

	expect([alone, runs()]).toEqual([
		['visual', 'Your picture alone'],
		['all', 'Your picture and your words together'],
	]);
});
