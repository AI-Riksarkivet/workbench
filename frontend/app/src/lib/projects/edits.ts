/**
 * What a reader changed in a form, kept apart from what stands, which others change meanwhile: a field left alone
 * follows it, and a save sends the changed fields alone. Pure: the forms of a project's settings and classes call it.
 */

/** `edits` with `change` made to them, less each field that is as it stands: a field put back is no change, so a save
 *  never sends it, even where someone else has changed it since. */
export function edited<T extends object>(
	stored: T,
	edits: Partial<T>,
	change: Partial<T>,
): Partial<T> {
	const next = { ...edits, ...change };
	for (const field of Object.keys(next) as (keyof T)[])
		if (next[field] === stored[field]) delete next[field];
	return next;
}
