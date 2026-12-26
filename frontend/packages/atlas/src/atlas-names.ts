/**
 * The names on the atlas's regions, the pure part: what a group is called, how fine the names are at a zoom, and how one
 * fades once the reader is inside its region. `atlas-regions.ts` says where each stands and `gpu-scatter.svelte` draws them.
 */
import type { CategoryChannel } from './atlas-legend.ts';
import type { GroupPlace } from './atlas-regions.ts';
import { tally, tallyPairs } from './codes.ts';

/** What a group is called, and the number that tells it from another of the same name; null where none is. */
export interface GroupName {
	text: string;
	number: string | null;
}

/** A name to draw on the map. */
export interface MapName extends GroupPlace, GroupName {
	/** Its colour on the map. */
	rgb: readonly [number, number, number];
}

/** The share of a cluster's points that must carry one topic for the cluster to be called by it. */
const ONE_TOPIC = 0.8;

/**
 * What each cluster is called: the topic at least {@link ONE_TOPIC} of its points carry, where the points carry
 * topics, with its number beside it where another cluster carries the same; else its number. Nothing else names
 * a cluster, so this is read from the points themselves, and a cluster of several topics stays a number.
 */
export function clusterNames(
	cluster: ArrayLike<number>,
	topics: CategoryChannel | null,
): Map<number, GroupName> {
	const counts = tally(cluster);
	for (const id of counts.keys()) if (id < 0) counts.delete(id);
	// How many of a cluster's points carry each topic, by the two together as one number.
	const span = topics?.labels.length ?? 0;
	const carried = topics ? tallyPairs(cluster, topics.codes, span) : new Map<number, number>();
	const topicOf = new Map<number, string>();
	const shared = new Map<string, number>();
	for (const [both, n] of carried) {
		const id = Math.floor(both / span);
		const label = topics?.labels[both % span];
		if (!label || n < (counts.get(id) ?? 0) * ONE_TOPIC) continue;
		topicOf.set(id, label);
		shared.set(label, (shared.get(label) ?? 0) + 1);
	}
	return new Map(
		[...counts.keys()].map((id) => {
			const topic = topicOf.get(id);
			if (topic === undefined) return [id, { text: `#${id}`, number: null }];
			return [id, { text: topic, number: (shared.get(topic) ?? 0) > 1 ? `#${id}` : null }];
		}),
	);
}

/** How strongly a group's name is drawn where the group reaches `across` px of a view `view` px wide: whole until
 *  it fills the view, as a broad one may at the fit already, then fading, and gone once the reader is well inside it. */
export function nameOpacity(across: number, view: number): number {
	const share = across / Math.max(1, view);
	return Math.min(1, Math.max(0, (1.3 - share) / 0.3));
}

/** How much closer than the fit the reader is where the second level of names takes the first's place; each further one
 *  takes as much again. */
const FINER_AT = 1.8;

/** Which of `levels` levels of names, the broadest first, is read at `zoom` times the fit. */
export function levelAt(zoom: number, levels: number): number {
	const steps = Math.floor(Math.log2(Math.max(zoom, 1e-6) / FINER_AT)) + 1;
	return Math.min(Math.max(0, levels - 1), Math.max(0, steps));
}
