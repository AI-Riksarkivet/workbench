/** A class's example is named by the link to an item in Explore, so what a person pastes and what is opened are one item. */
import { describe, expect, it } from 'vitest';
import { itemHref, itemOfLink } from './item-link.ts';

const ORIGIN = 'https://workbench.example';

describe('an item named by its link', () => {
	it('is the item the link opens, whatever else the address carries', () => {
		const item = { dataset: 'lake~acme$letters', key: 'letter%2F001/0' };
		const href = itemHref(item.dataset, item.key);

		expect(itemOfLink(`${ORIGIN}${href}&q=harbour&panels=player`, ORIGIN)).toEqual(item);
	});

	it.each([
		['words that are no link', 'the first letter'],
		['a dataset with no item open', `${ORIGIN}/datasets/lake~acme%24letters`],
		[
			'an item of another workbench',
			'https://elsewhere.example/datasets/lake~acme%24letters?row=a',
		],
		['a page that is no dataset', `${ORIGIN}/projects/letters?row=a`],
	])('is null for %s', (_what, text) => {
		expect(itemOfLink(text, ORIGIN)).toBeNull();
	});
});
