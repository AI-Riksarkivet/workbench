/**
 * atlas-legend — PURE legend math for AtlasMap (no Svelte, no DOM, no store).
 *
 * The legends summarise WHAT'S IN VIEW: counts + distribution bars are tallied
 * over the `visible` points (those both the filter and the selection leave lit;
 * null ⇒ nothing active ⇒ every point). Swatch colours read the
 * SAME `hueCss` hues the WebGPU scatter uses, so a swatch can never disagree
 * with its points. Every function here is single-responsibility + unit-testable.
 */
import type { Matches } from './atlas-state.svelte.ts';
import { tally } from './codes.ts';
import { ATLAS_PALETTE, hueCss } from './atlas-colors.ts';

export type ClusterLegendRow = { id: number; color: string; count: number; frac: number };
export type CategoryLegendRow = {
	code: number;
	label: string;
	color: string;
	count: number;
	frac: number;
	empty: boolean;
};
// `codes` is `ArrayLike<number>` (not `readonly number[]`) so an `Int32Array`
// from the points payload satisfies it — consumers only index + read `.length`.
export type CategoryChannel = { codes: ArrayLike<number>; labels: readonly string[] };
/** The order groups take their hues in, by their code: 0 the first, up to `hues` of them; the rest share a grey. */
export type Ranking = { slotOf: ReadonlyMap<number, number>; hues: number };

/**
 * Which group takes which hue: the largest the first, told once from the points there are to tell from and kept, so no
 * group changes a colour that was seen; one met later comes after those told.
 */
export class Ranks {
	#of: object | null = null;
	readonly #held = new Map<string, Map<number, number>>();

	/** The order of the groups `codes` puts the points in, under `mode`, of the points held in `of`; a code `isNone` says
	 *  names no group has no place; null until it is told. `stands` is how many rows each point stands for (one each where
	 *  it is null), and `settled` whether these are all the points there will be to tell by. */
	read(
		of: object,
		mode: string,
		codes: ArrayLike<number>,
		isNone: (code: number) => boolean,
		{ stands = null, settled }: { stands?: Float32Array | null; settled: boolean },
	): ReadonlyMap<number, number> | null {
		if (this.#of !== of) {
			this.#of = of;
			this.#held.clear();
		}
		const told = this.#held.get(mode);
		if (told === undefined && !settled) return null;
		const counts = stands === null ? tally(codes) : weighed(codes, stands);
		const held = new Map(told);
		[...counts]
			.filter(([code, n]) => n > 0 && !held.has(code) && !isNone(code))
			.sort((a, b) => b[1] - a[1] || a[0] - b[0])
			.forEach(([code]) => held.set(code, held.size));
		this.#held.set(mode, held);
		return held;
	}
}

/** How many rows the points of each code stand for. */
function weighed(codes: ArrayLike<number>, stands: Float32Array): Map<number, number> {
	const counts = new Map<number, number>();
	for (let i = 0; i < codes.length; i++)
		if (stands[i]! > 0) counts.set(codes[i]!, (counts.get(codes[i]!) ?? 0) + stands[i]!);
	return counts;
}

/** The points a filter and a selection both leave lit, a byte a point, 1 for one that is, and how many they are; null while
 *  neither is on. */
export function visibleOf(
	matches: Matches | null,
	selected: ReadonlySet<number> | null,
	count: number,
): Matches | null {
	if (selected === null) return matches;
	const mask = new Uint8Array(count);
	let lit = 0;
	for (const i of selected)
		if (matches === null || matches.mask[i] === 1) {
			mask[i] = 1;
			lit += 1;
		}
	return { mask, count: lit };
}

/** Largest value (≥1) — normalises the distribution bars. */
function maxCount(values: Iterable<number>): number {
	let max = 1;
	for (const v of values) if (v > max) max = v;
	return max;
}

/** Legend rows for cluster mode (clickable to select a cluster). Caller guards
 *  that the points have a `cluster` column and `ranking` is resolved. */
export function buildClusterLegend(
	cluster: ArrayLike<number>,
	{ slotOf, hues }: Ranking,
	visible: Uint8Array | null,
	isDark: boolean,
	loaded: Uint8Array | null = null,
): ClusterLegendRow[] {
	const rows = [...tally(cluster, visible, loaded).entries()].filter(([id]) => id >= 0);
	const max = maxCount(rows.map(([, count]) => count));
	return rows
		.map(([id, count]) => {
			const rank = slotOf.get(id) ?? hues;
			const { other } = isDark ? ATLAS_PALETTE.dark : ATLAS_PALETTE.light;
			const color = rank < hues ? hueCss(rank, isDark) : other;
			return { id, color, count, frac: count / max };
		})
		.sort((a, b) => b.count - a.count);
}

/** Distinct non-noise cluster count + noise (unclustered) point count — for
 *  the legend's "showing X of Y" line and the noise summary row. */
export function clusterStats(
	cluster: ArrayLike<number> | undefined,
	visible: Uint8Array | null,
	loaded: Uint8Array | null = null,
): { total: number; noise: number } {
	if (!cluster) return { total: 0, noise: 0 };
	let total = 0;
	let noise = 0;
	for (const [id, count] of tally(cluster, visible, loaded)) {
		if (id < 0) noise += count;
		else total++;
	}
	return { total, noise };
}

/** Legend rows for the active categorical colour mode (language / topic /
 *  doc_topic) — same hues the map uses, clickable to select that category. */
export function buildCategoryLegend(
	channel: CategoryChannel | null,
	{ slotOf, hues }: Ranking,
	visible: Uint8Array | null,
	isDark: boolean,
	loaded: Uint8Array | null = null,
): CategoryLegendRow[] {
	if (!channel) return [];
	const { codes, labels } = channel;
	const { other: grey, noise: noiseCss } = isDark ? ATLAS_PALETTE.dark : ATLAS_PALETTE.light;
	const counts = tally(codes, visible, loaded);
	const max = maxCount([...counts].filter(([code]) => labels[code]).map(([, n]) => n));
	return [...counts.entries()]
		.map(([code, count]) => {
			const raw = labels[code] ?? '';
			const empty = raw === '';
			const rank = slotOf.get(code) ?? hues;
			return {
				code,
				count,
				empty,
				frac: empty ? 0 : count / max,
				label: empty ? 'No value' : raw,
				color: empty ? noiseCss : rank < hues ? hueCss(rank, isDark) : grey,
			};
		})
		.sort((a, b) => Number(a.empty) - Number(b.empty) || b.count - a.count);
}

/** Humanize a channel's or a column's name for a menu, tab or legend label, in sentence case as every control
 *  label is (`doc_topic` → `Doc topic`). */
export function channelLabel(name: string): string {
	const words = name.split(/[_\s]+/).filter((w) => w.length > 0);
	const text = words.join(' ');
	return text.charAt(0).toUpperCase() + text.slice(1);
}
