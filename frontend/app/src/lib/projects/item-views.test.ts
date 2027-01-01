import { describe, expect, it } from 'vitest';

import { openingView, shownAs, viewAsked, viewsFor } from './item-views.ts';

describe('the one screen of a project’s items', () => {
	it('opens on what waits for the reader, a review first, and on every item where nothing does', () => {
		const reviewer = { labels: true, reviews: true };
		const annotator = { labels: true, reviews: false };
		expect(openingView({ ...reviewer, toLabel: 4, toReview: 2 })).toBe('review');
		expect(openingView({ ...reviewer, toLabel: 4, toReview: 0 })).toBe('label');
		expect(openingView({ ...annotator, toLabel: 4, toReview: 2 })).toBe('label');
		expect(openingView({ ...annotator, toLabel: 0, toReview: 2 })).toBe('items');
		expect(openingView({ labels: false, reviews: false, toLabel: 4, toReview: 2 })).toBe('items');
	});

	it('does not open before the count that decides it is read', () => {
		const reviewer = { labels: true, reviews: true };
		expect(openingView({ ...reviewer, toLabel: 4, toReview: null })).toBeNull();
		expect(openingView({ ...reviewer, toLabel: null, toReview: 0 })).toBeNull();
		expect(openingView({ ...reviewer, toLabel: null, toReview: 1 })).toBe('review');
	});

	it('offers only what the reader can do', () => {
		const nothing = { labels: false, reviews: false, annotates: false };
		expect(viewsFor({ ...nothing, labels: true, annotates: true })).toEqual([
			'label',
			'browse',
			'items',
		]);
		// A project that takes no more labels still has the reader's own work to look through.
		expect(viewsFor({ ...nothing, annotates: true })).toEqual(['browse', 'items']);
		expect(viewsFor(nothing)).toEqual(['items']);
	});

	it('shows the grid by itself only to label whole items, and as the address asks anywhere', () => {
		const at = (query: string) => new URLSearchParams(query);
		expect(shownAs(at(''), 'label', true)).toBe('grid');
		expect(shownAs(at(''), 'label', false)).toBe('list');
		expect(shownAs(at(''), 'review', true)).toBe('list');
		expect(shownAs(at('as=grid'), 'review', false)).toBe('grid');
		expect(shownAs(at('as=list'), 'label', true)).toBe('list');
		expect(viewAsked(at('tab=browse'))).toBe('browse');
		expect(viewAsked(at('tab=settings'))).toBeNull();
	});
});
