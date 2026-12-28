/**
 * atlas-legend — PURE legend math for AtlasMap (no Svelte, no DOM, no store).
 *
 * The legends summarise WHAT'S IN VIEW: counts + distribution bars are tallied
 * over the points picked, else over the `visible` ones (those the filter leaves lit;
 * null ⇒ nothing active ⇒ every point). Swatch colours read the
 * SAME `hueCss` hues the WebGPU scatter uses, so a swatch can never disagree
 * with its points. Every function here is single-responsibility + unit-testable.
 */
import type { DictColumn } from './points.ts';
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
 * Which group takes which hue: the largest the first, those of one size by their names, told once from the points there
 * are to tell from and kept, so no group changes a colour that was seen; one met later comes after those told.
 */
export class Ranks {
	#of: object | null = null;
	readonly #held = new Map<string, Map<number, number>>();

	/** The order of the groups `codes` puts the points in, under `mode`, of the points held in `of`; null until it is told.
	 *  `labels` name the groups by their code, one with no name being none, or are null where a group is its number, a
	 *  negative one being none. `settled` is whether these are all the points there will be to tell by. `sample` gives the
	 *  codes of a sample of the whole, which tell the order alone: they are the same wherever the map is drawn, and the
	 *  points read beside them are what its view happens to show, so a group the sample holds none of is placed after its
	 *  own by its name, never by how many of its points are shown. */
	read(
		of: object,
		mode: string,
		codes: ArrayLike<number>,
		{
			labels,
			sample,
			settled,
		}: {
			labels: readonly string[] | null;
			sample?: (() => ArrayLike<number>) | undefined;
			settled: boolean;
		},
	): ReadonlyMap<number, number> | null {
		if (this.#of !== of) {
			this.#of = of;
			this.#held.clear();
		}
		const told = this.#held.get(mode);
		if (told === undefined && !settled) return null;
		const held = new Map(told);
		type Met = [code: number, count: number];
		// By the name itself: a channel's codes stand in the order its labels arrived, which is the view's too.
		const byName = ([a]: Met, [b]: Met): number =>
			labels === null ? a - b : labels[a]! < labels[b]! ? -1 : 1;
		const bySize = (a: Met, b: Met): number => b[1] - a[1] || byName(a, b);
		const place = (met: ArrayLike<number>, order: (a: Met, b: Met) => number): void =>
			[...tally(met)]
				.filter(([code]) => !held.has(code) && code >= 0 && (labels === null || labels[code]))
				.sort(order)
				.forEach(([code]) => held.set(code, held.size));
		if (told === undefined && sample) place(sample(), bySize);
		place(codes, sample ? byName : bySize);
		this.#held.set(mode, held);
		return held;
	}
}

/** The codes of `picked`, a channel's as it was read when its points were picked, as `now` gives them: the same labels read
 *  again may stand at other codes. */
export function codesNow(picked: DictColumn, now: { labels: readonly string[] }): Int32Array {
	const codeOf = new Map(now.labels.map((label, code) => [label, code]));
	const codes = picked.labels.map((label) => codeOf.get(label) ?? -1);
	return picked.codes.map((code) => codes[code] ?? -1);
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
		.sort((a, b) => b.count - a.count || a.id - b.id);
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
		.sort(
			(a, b) =>
				Number(a.empty) - Number(b.empty) ||
				b.count - a.count ||
				Number(a.label > b.label) - Number(a.label < b.label),
		);
}

/** Humanize a channel's or a column's name for a menu, tab or legend label, in sentence case as every control
 *  label is (`doc_topic` → `Doc topic`). */
export function channelLabel(name: string): string {
	const words = name.split(/[_\s]+/).filter((w) => w.length > 0);
	const text = words.join(' ');
	return text.charAt(0).toUpperCase() + text.slice(1);
}
