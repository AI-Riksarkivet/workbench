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

/** The one name a dataset goes by wherever it stands: the last part of its namespace in words, its first letter a
 *  capital, or its source's own for a source's root. The id is what tells two of one name apart. */
export function datasetName(id: string): string {
	const { source, namespace } = datasetParts(id);
	return inWords(namespace?.split('$').at(-1) || source || id);
}

/** A part of an id in words, its first letter a capital. */
export function inWords(part: string): string {
	const words = part.replaceAll(/[_-]+/g, ' ').trim();
	return words === '' ? part : words.charAt(0).toUpperCase() + words.slice(1);
}

/** What tells apart the datasets of `listed` that are shown by one name, in words, by id: the namespace above, or as
 *  much of the way above it as no other of that name has ("Workbench demo / Demo"), the source's name last. One whose
 *  name is its own is not in it. */
export function toldApart(listed: readonly { id: string; name: string }[]): Map<string, string> {
	const byName = Map.groupBy(listed, ({ name }) => name);
	const out = new Map<string, string>();
	for (const same of byName.values()) {
		if (same.length < 2) continue;
		const ways = same.map(({ id }) => {
			const { source, namespace } = datasetParts(id);
			const above = namespace?.split('$').slice(0, -1) ?? [];
			const way = [...(source === null ? [] : [source]), ...above].map(inWords);
			// A source and a namespace in it of one name say it once.
			return { id, way: way.filter((step, i) => step !== way[i - 1]) };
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
