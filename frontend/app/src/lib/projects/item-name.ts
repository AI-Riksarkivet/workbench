/**
 * What an item is called where a person reads it (the canvas's name and breadcrumb, the queue's item column, the quick
 * view): its document's title and where in it the item is, read off the dataset's own declaration of its rows, never
 * its key.
 */
import { formatClock } from '#lib/media/time/timeline.ts';

/** The parts of a dataset's view the name is read through (`DatasetView`). */
export interface NamingView {
	title(row: Record<string, unknown>): string;
	time(row: Record<string, unknown>): { start: number; end: number } | null;
	caption(row: Record<string, unknown>): string | null;
	/** The row's identity, the document's key first (`identity.key_fields`). */
	readonly keyFields: readonly string[];
}

/**
 * The item's name in two parts: what it is (its document's title) and where in that document it is, each said apart so
 * a narrow cell can cut the first and keep the second whole (two pages of one letter are told apart by the place alone).
 * The place is the stretch of the recording; else what the row's caption adds after the title (a page's own words for
 * where it is), or the whole caption where it does not start with the title; else its place in the document (its last
 * key, counted from one). `sep` is what joins them in the name (", ", " · "), empty where there is no place.
 */
export function itemNameParts(
	view: NamingView,
	row: Record<string, unknown>,
): { title: string; sep: string; place: string } {
	const title = view.title(row);
	const time = view.time(row);
	if (time)
		return { title, sep: ', ', place: `${formatClock(time.start)}–${formatClock(time.end)}` };
	const caption = view.caption(row);
	if (caption && caption !== title)
		return caption.startsWith(title) && title !== ''
			? splitAfter(title, caption.slice(title.length))
			: { title: caption, sep: '', place: '' };
	const place = view.keyFields.length > 1 ? row[view.keyFields.at(-1) ?? ''] : undefined;
	return typeof place === 'number' && Number.isInteger(place)
		? { title, sep: ' · ', place: `part ${place + 1}` }
		: { title, sep: '', place: '' };
}

/** What a caption adds after its title, split into the separator it starts with (its leading spaces and punctuation)
 *  and the place itself. */
function splitAfter(title: string, rest: string): { title: string; sep: string; place: string } {
	const sep = /^[\s\p{P}]*/u.exec(rest)?.[0] ?? '';
	return { title, sep, place: rest.slice(sep.length) };
}

/** The item's name, its title and its place in one string (`itemNameParts`). */
export function itemName(view: NamingView, row: Record<string, unknown>): string {
	const { title, sep, place } = itemNameParts(view, row);
	return `${title}${sep}${place}`;
}
