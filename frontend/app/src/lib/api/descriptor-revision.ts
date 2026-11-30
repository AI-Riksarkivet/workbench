/**
 * The revision of each dataset's person-set descriptor this tab saw a save or a clear answer (the annotator's
 * `PUT`/`DELETE /descriptors/{dataset}`). The viewer serves what it holds for a while after a change made through the
 * annotator; a read naming a newer revision (`?descriptor_revision=`) is checked before it is answered, so the person who
 * saved sees their save at once. Kept for the tab's life: every later read of the dataset names it.
 */
const known = new Map<string, number>();

/** Remember the revision a save or a clear of `dataset` answered. */
export function noteDescriptorRevision(dataset: string, revision: number): void {
	known.set(dataset, Math.max(revision, known.get(dataset) ?? 0));
}

/** The query a read of `dataset` names it by (`?descriptor_revision=N`), or '' when this tab saw no change of it. */
export function descriptorRevisionQuery(dataset: string): string {
	const revision = known.get(dataset);
	return revision === undefined ? '' : `?descriptor_revision=${revision}`;
}

/** `path` (an explorer read: `/api/datasets/<id>/…` or one naming `?dataset=<id>`) with the revision this tab saw of
 *  that dataset added, so search and the descriptor the explorer reads are checked as the facts are. */
export function withDescriptorRevision(path: string): string {
	const url = new URL(path, 'http://path.invalid');
	const named = /^\/api\/datasets\/([^/]+)\/descriptor$/.exec(url.pathname);
	const dataset = named ? decodeURIComponent(named[1] ?? '') : url.searchParams.get('dataset');
	const revision = dataset === null ? undefined : known.get(dataset);
	if (revision === undefined || url.searchParams.has('descriptor_revision')) return path;
	url.searchParams.set('descriptor_revision', String(revision));
	return `${url.pathname}${url.search}`;
}

/** Forget every revision: a sign-out ends what this tab saw. */
export function forgetDescriptorRevisions(): void {
	known.clear();
}
