import { describe, expect, it } from 'vitest';

import { WHOLE_DOCUMENT, itemNameParts, itemTitle, type NamingView } from './item-name.ts';

/** A view read off plain fields: `title`, `caption`, a `start`/`end` stretch, the key fields given. */
const view = (
	keyFields: string[] = ['doc_id'],
	mediaKind: NamingView['mediaKind'] = 'none',
): NamingView => ({
	mediaKind,
	titleFields: ['title'],
	title: (row) => String(row.title || row.doc_id || ''),
	caption: (row) => (typeof row.caption === 'string' ? row.caption : null),
	time: (row) =>
		typeof row.start === 'number' && typeof row.end === 'number'
			? { start: row.start, end: row.end }
			: null,
	keyFields,
});

describe('itemNameParts', () => {
	it('a stretch of a recording is its place', () => {
		expect(itemNameParts(view(), { title: 'Budget debate', start: 865, end: 893 })).toEqual({
			title: 'Budget debate',
			sep: ', ',
			place: '14:25–14:53',
		});
	});

	it('a caption that starts with the title gives what it adds, its separator apart', () => {
		expect(itemNameParts(view(), { title: 'A letter', caption: 'A letter · page 2' })).toEqual({
			title: 'A letter',
			sep: ' · ',
			place: 'page 2',
		});
	});

	it('a caption with no title of its own to start from is the whole name, with no place', () => {
		expect(itemNameParts(view(), { title: '', caption: 'page 2 of a letter' })).toEqual({
			title: 'page 2 of a letter',
			sep: '',
			place: '',
		});
		expect(itemNameParts(view(), { title: 'A letter', caption: 'Its second page' })).toEqual({
			title: 'Its second page',
			sep: '',
			place: '',
		});
	});

	it('else the last key, counted from one: a page of pictures, a part of anything else, and nothing where the key says no place', () => {
		const keyed = view(['doc_id', 'chunk_id']);
		const row = { title: 'A letter', doc_id: 'l1', chunk_id: 0 };
		expect(itemNameParts(keyed, row)).toEqual({ title: 'A letter', sep: ' · ', place: 'part 1' });
		expect(itemNameParts(view(['doc_id', 'chunk_id'], 'image'), row).place).toBe('page 1');
		for (const row of [
			{ title: 'A letter', doc_id: 'l1' },
			// The document opened as a whole, its other keys made up.
			{ title: 'A letter', doc_id: 'l1', chunk_id: 0, [WHOLE_DOCUMENT]: true },
		])
			expect(itemNameParts(keyed, row)).toEqual({ title: 'A letter', sep: '', place: '' });
	});
});

it('an item is headed by its title, else by its caption as its name is, and by its key only where it has neither', () => {
	const row = { doc_id: 'l1', caption: 'A map of the harbour' };
	expect(itemTitle(view(), { ...row, title: 'A letter' })).toBe('A letter');
	expect(itemTitle(view(), row)).toBe('A map of the harbour');
	expect(itemTitle(view(), { doc_id: 'l1', title: '' })).toBe('l1');
});
