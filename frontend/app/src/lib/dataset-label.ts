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

/** A dataset's name for a person: the last part of its namespace in words, its first letter a capital. A source's root
 *  has no name of its own and is called by its tables, as they are. The id is what tells two of one name apart. */
export function readableName(id: string, tables: readonly string[] = []): string {
	const last = datasetParts(id).namespace?.split('$').at(-1);
	if (!last) return tables.length > 0 ? [...tables].sort().join(', ') : 'The root';
	return inWords(last);
}

function inWords(part: string): string {
	const words = part.replaceAll(/[_-]+/g, ' ').trim();
	return words === '' ? part : words.charAt(0).toUpperCase() + words.slice(1);
}

/** What tells apart the datasets of `listed` that share a {@link readableName}, in words, by id: the namespace above,
 *  or as much of the way above it as no other of that name has ("Workbench demo / Demo"), the source's name last. One
 *  whose name is its own is not in it. */
export function toldApart(
	listed: readonly { id: string; tables: readonly string[] }[],
): Map<string, string> {
	const byName = Map.groupBy(listed, ({ id, tables }) => readableName(id, tables));
	const out = new Map<string, string>();
	for (const same of byName.values()) {
		if (same.length < 2) continue;
		const ways = same.map(({ id }) => {
			const { source, namespace } = datasetParts(id);
			const above = namespace?.split('$').slice(0, -1) ?? [];
			return { id, way: [...(source === null ? [] : [source]), ...above].map(inWords) };
		});
		for (const { id, way } of ways) {
			const upTo = (steps: number, of: string[]): string => of.slice(-steps).join(' / ');
			let steps = 1;
			while (
				steps < way.length &&
				ways.some((other) => other.id !== id && upTo(steps, other.way) === upTo(steps, way))
			)
				steps++;
			if (way.length > 0) out.set(id, upTo(steps, way));
		}
	}
	return out;
}
