/**
 * A dataset's name as a person reads it: its id is the source's name, a `~`, and the namespace within
 * the source (`workbench.sources`), the root's being empty. Pure, so the list and the dataset's own
 * page name it alike.
 */

/** The source and the namespace within it; `null` namespace for the source's root. */
export function datasetParts(id: string): { source: string | null; namespace: string | null } {
	const at = id.indexOf('~');
	if (at === -1) return { source: null, namespace: id };
	const namespace = id.slice(at + 1);
	return { source: id.slice(0, at), namespace: namespace === '' ? null : namespace };
}

/** The name a dataset is shown by where its tables are not at hand (the sidebar's switcher): its namespace within its
 *  source, or the source's own name for its root; the id itself where it names no source. */
export function datasetName(id: string): string {
	const { source, namespace } = datasetParts(id);
	return namespace ?? source ?? id;
}
