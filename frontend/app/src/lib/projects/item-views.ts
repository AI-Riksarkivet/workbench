/**
 * A project's items are one screen, looked at four ways: the items open to the reader's labeling, those waiting for
 * their review, the labeled work, and every item. Each is a `?tab=` of the address, as Settings and Publish are; an
 * address that names none opens on what waits for the reader (`openingView`). What waits is a list or a grid of
 * pictures (`?as=`): the grid by default where the project has a class that labels a whole item, since labeling many at
 * once is then one key each, and the list, which leads to the canvas, where it has none.
 */
import type { QueueView } from './queue-view.ts';

export const ITEM_VIEWS = [
	{ id: 'label', title: 'To label' },
	{ id: 'review', title: 'To review' },
	{ id: 'browse', title: 'Labeled' },
	{ id: 'items', title: 'All' },
] as const;
export type ItemView = (typeof ITEM_VIEWS)[number]['id'];

type Params = Pick<URLSearchParams, 'get' | 'toString'>;

/** The view an address names; null where it names none. */
export const viewAsked = (params: Params): ItemView | null =>
	ITEM_VIEWS.find(({ id }) => id === params.get('tab'))?.id ?? null;

/** What a reader may do with items here, and how many wait for each: null until it is counted. */
export interface Waiting {
	/** Whether the project takes labels now and the reader may label. */
	labels: boolean;
	reviews: boolean;
	/** Whether the reader labels here at all, so may have labeled work to look through. */
	annotates: boolean;
	toLabel: number | null;
	toReview: number | null;
}

/** The views offered: what the reader cannot do is not one of them. */
export const viewsFor = ({
	labels,
	reviews,
	annotates,
}: Pick<Waiting, 'labels' | 'reviews' | 'annotates'>): ItemView[] => {
	const may = { label: labels, review: reviews, browse: reviews || annotates, items: true };
	return ITEM_VIEWS.map(({ id }) => id).filter((id) => may[id]);
};

/** Where the screen opens: on the work waiting for the reader's review, else on the items they may label, else on every
 *  item; null while a count that decides it is still being read. */
export function openingView({
	labels,
	reviews,
	toLabel,
	toReview,
}: Omit<Waiting, 'annotates'>): ItemView | null {
	if (reviews) {
		if (toReview === null) return null;
		if (toReview > 0) return 'review';
	}
	if (labels) {
		if (toLabel === null) return null;
		if (toLabel > 0) return 'label';
	}
	return 'items';
}

/** How a view that waits for the reader is shown: as the address asks, else the grid only to label whole items. */
export function shownAs(params: Params, view: 'label' | 'review', whole: boolean): QueueView {
	const asked = params.get('as');
	if (asked === 'list' || asked === 'grid') return asked;
	return view === 'label' && whole ? 'grid' : 'list';
}
