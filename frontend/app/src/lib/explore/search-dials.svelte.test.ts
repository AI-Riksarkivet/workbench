import { expect, it } from 'vitest';
import { SearchDials } from './search-dials.svelte.ts';

it('a new search keeps every filter the spec carries: its fields, its SQL, its prefilter and its topic', () => {
	const spec = {
		q: 'harbour',
		mode: 'fts' as const,
		filters: { collection: 'Letters' },
		where: 'year > 1850',
		prefilter: false,
		topic: 'Letters',
	};
	const dials = new SearchDials(spec);
	dials.q = 'ships';
	expect(dials.build(spec, null)).toMatchObject({
		q: 'ships',
		filters: { collection: 'Letters' },
		where: 'year > 1850',
		prefilter: false,
		topic: 'Letters',
	});
});
