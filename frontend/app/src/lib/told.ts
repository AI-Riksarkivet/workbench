import { counted } from '#lib/words.ts';

/**
 * A done action told as a sentence, the same way on every page: naming the item (``subject`` a name) or counting the
 * items (a number), as an action on a project's items ("Claimed: 3 items.") and one on a dataset's saved view
 * ("Shared: Letters by year.") are told.
 */
export function told(done: string, subject: string | number): string {
	return typeof subject === 'number'
		? `${done}: ${counted(subject, 'item')}.`
		: `${done}: ${subject}.`;
}

/** What a send of `sent` items to a project did, and nothing it did not: `already` of them were there. */
export function toldSent(sent: number, already: number): string {
	const items = `Sent ${counted(sent, 'item')}`;
	return already === 0
		? `${items}.`
		: `${items}: ${sent - already} new, ${already} already in the project.`;
}
