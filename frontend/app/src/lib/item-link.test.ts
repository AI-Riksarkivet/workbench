/** A class's example is named by the link to an item in Explore, so what a person pastes and what is opened are one item. */
import { describe, expect, it } from 'vitest';
import { exploreItemHref, itemHref, itemOfLink, searchOfTable } from './item-link.ts';

const ORIGIN = 'https://workbench.example';

describe('an item named by its link', () => {
	it('is the item the link opens, whatever else the address carries', () => {
		const item = { dataset: 'lake~acme$letters', key: 'letter%2F001/0' };
		// The same key in another table of the dataset is another item.
		const reply = { ...item, table: 'replies' };

		expect(
			[item, reply].map((one) =>
				itemOfLink(`${ORIGIN}${itemHref(one)}&q=harbour&panels=player`, ORIGIN),
			),
		).toEqual([item, reply]);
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

it("opens a task's item among the rows of the table it was read from, naming its search where it is not the default", () => {
	const letters = { name: 'default', row_table: 'letters' };
	const replies = { name: 'answers', row_table: 'replies' };
	const view = {
		id: 'lake~acme$letters',
		searchTables: [letters, replies],
		searchTable: () => letters,
	} as unknown as Parameters<typeof searchOfTable>[0];
	const opened = (table: string | null): string | null | undefined => {
		const href = exploreItemHref(
			view.id,
			'letter-001/0',
			searchOfTable(view, table),
			{ project: 'p', task: 't', pass: 'label' },
			null,
		);
		return href && new URL(href, ORIGIN).searchParams.get('table');
	};

	expect(['$replies', '$letters', '$gone'].map((t) => opened(`${view.id}${t}`))).toEqual([
		'answers',
		null,
		null,
	]);
	expect(opened(null)).toBeNull();
});
