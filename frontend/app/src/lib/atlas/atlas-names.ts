/**
 * The names on the atlas's regions, the pure part: where a colour's group of points has its middle, what it is called,
 * and how it fades once the reader is inside it. `gpu-scatter.svelte` draws them.
 */
import type { CategoryChannel } from './atlas-legend.ts';

/** Where a group of points lies, in data units. */
export interface GroupPlace {
	x: number;
	y: number;
	count: number;
	/** How far its points lie from its middle: their root mean square distance. */
	spread: number;
	/** The first of its points. */
	first: number;
}

/** What a group is called, and the number that tells it from another of the same name; null where none is. */
export interface GroupName {
	text: string;
	number: string | null;
}

/** A name to draw on the map. */
export interface MapName extends GroupPlace, GroupName {
	/** Its group's colour, for the mark beside it. */
	rgb: readonly [number, number, number];
}

/** A group spread at least this share as far as all the points together has no region of its own: its middle would name
 *  a place its points are not in. */
const SCATTERED = 0.7;

interface Sum {
	n: number;
	x: number;
	y: number;
	squares: number;
	first: number;
}

/** Each group's place among the points `drawn` (every one when null); a negative code is noise and has none. */
export function groupPlaces(
	codes: ArrayLike<number>,
	xs: ArrayLike<number>,
	ys: ArrayLike<number>,
	drawn: Uint8Array | null = null,
): Map<number, GroupPlace> {
	const sums = new Map<number, Sum>();
	const all: Sum = { n: 0, x: 0, y: 0, squares: 0, first: -1 };
	let code = -1;
	let held: Sum | undefined;
	for (let i = 0; i < codes.length; i++) {
		if (drawn !== null && drawn[i] !== 1) continue;
		const c = codes[i]!;
		if (c < 0) continue;
		// Points of one group often follow each other: the last one's sum is kept at hand.
		if (c !== code || held === undefined) {
			code = c;
			held = sums.get(c);
			if (held === undefined) sums.set(c, (held = { n: 0, x: 0, y: 0, squares: 0, first: i }));
		}
		const x = xs[i]!;
		const y = ys[i]!;
		held.n += 1;
		held.x += x;
		held.y += y;
		held.squares += x * x + y * y;
		all.n += 1;
		all.x += x;
		all.y += y;
		all.squares += x * x + y * y;
	}
	const spreadOf = (s: Sum): number =>
		Math.sqrt(Math.max(0, s.squares / s.n - (s.x / s.n) ** 2 - (s.y / s.n) ** 2));
	const whole = all.n > 0 ? spreadOf(all) : 0;
	const places = new Map<number, GroupPlace>();
	for (const [group, s] of sums) {
		const spread = spreadOf(s);
		if (sums.size > 1 && spread > whole * SCATTERED) continue;
		places.set(group, { x: s.x / s.n, y: s.y / s.n, count: s.n, spread, first: s.first });
	}
	return places;
}

/** The share of a cluster's points that must carry one topic for the cluster to be called by it. */
const ONE_TOPIC = 0.8;

/**
 * What each cluster is called: the topic at least {@link ONE_TOPIC} of its points carry, where the atlas declares a
 * topic channel, with its number beside it where another cluster carries the same; else its number. No descriptor names
 * a cluster, so this is read from the points themselves, and a cluster of several topics stays a number.
 */
export function clusterNames(
	cluster: ArrayLike<number>,
	topics: CategoryChannel | null,
): Map<number, GroupName> {
	const counts = new Map<number, number>();
	// How many of a cluster's points carry each topic, by the two together as one number: a map of a million points is
	// read through one lookup a point.
	const span = topics?.labels.length ?? 0;
	const carried = new Map<number, number>();
	for (let i = 0; i < cluster.length; i++) {
		const id = cluster[i]!;
		if (id < 0) continue;
		counts.set(id, (counts.get(id) ?? 0) + 1);
		const code = topics?.codes[i];
		if (code !== undefined) carried.set(id * span + code, (carried.get(id * span + code) ?? 0) + 1);
	}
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

/** How strongly a group's name is drawn where the group reaches `across` px of a view `view` px wide: whole while it is
 *  a part of the view, fading as it fills it, gone once the reader is inside it. */
export function nameOpacity(across: number, view: number): number {
	const share = across / Math.max(1, view);
	return Math.min(1, Math.max(0, (0.6 - share) / 0.3));
}
