/**
 * A done action told as a sentence, the same way on every page: naming the item (``subject`` a name) or counting the
 * items (a number), as an action on a project's items ("Claimed: 3 items.") and one on a dataset's saved view
 * ("Shared: Letters by year.") are told.
 */
export function told(done: string, subject: string | number): string {
	return typeof subject === 'number'
		? `${done}: ${subject} item${subject === 1 ? '' : 's'}.`
		: `${done}: ${subject}.`;
}
