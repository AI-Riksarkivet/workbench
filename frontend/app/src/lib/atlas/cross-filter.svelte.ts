/**
 * Shared bidirectional cross-filter state for the atlas ⇄ search workspace.
 *
 * One singleton store, two independent Sets over the SAME point universe (the
 * loaded atlas points), keyed by point INDEX (not the descriptor-identity
 * string — index Sets avoid stringify churn on the hot recolour path):
 *
 *   • `filteredIds` — the SEARCH + facet result set projected to point indices
 *     (`null` ⇒ no active search; the whole corpus is in scope).
 *   • `selectedIds` — what the user picked ON THE MAP (lasso / box / cluster /
 *     legend / click).
 *
 * Over both, while an item's neighbours are listed (`near`), they and it alone are lit.
 *
 * The map recolour reads BOTH Sets per point: a search miss (`filteredIds`)
 * ghosts a point hardest, a selection miss (`selectedIds`) dims it less — so a
 * lasso AFTER a search shows the hits inside the lasso, and a search AFTER a
 * lasso re-highlights within the selection — bidirectional lock-step.
 *
 * Renderer-agnostic: holds plain Sets + scalars, no EmbeddingView types. The
 * map component derives its per-point RGBA alpha from the two Sets; the page
 * feeds `setFilteredFromHits` the hits' columns and reads `selectedIds`.
 */

import type { AtlasPoints, AtlasSpace, Rows } from '@workbench/explorer-api';
import { activeView } from '@workbench/explorer-api/descriptor';
import { hitKey, rowKeysOf } from '#lib/explore/utils.ts';
import type { ThumbPlacement } from './atlas-thumbs.ts';

/** Colour channel for the scatter (legend + per-point recolour). `cluster` and
 *  `none` are special; any other value is a declared atlas-channel name read
 *  from the descriptor (`activeView().atlasChannels(space)`). */
export type ColorBy = 'cluster' | 'none' | (string & {});

/** Build a `descriptor-identity → point index` map once per loaded space. The
 *  key is the joined identity key fields — the doc key resolved through the
 *  point's `doc` dictionary, the remaining key fields read from `points.keys` —
 *  so it matches {@link hitKey}/`rowKey` and a search hit shares its point's key. */
export function buildKeyIndex(
	pts: AtlasPoints,
	from = 0,
	to: number = pts.doc.length,
	map: Map<string, number> = new Map<string, number>(),
): Map<string, number> {
	const view = activeView();
	const keyFields = view.keyFields;
	const docKeyField = view.docKeyField;
	for (let i = from; i < to; i++) {
		const parts: string[] = [];
		let ok = true;
		for (const field of keyFields) {
			if (field === docKeyField) {
				const dc = pts.doc[i];
				const d = dc !== undefined ? pts.docs[dc] : undefined;
				if (d === undefined) {
					ok = false;
					break;
				}
				parts.push(d);
			} else {
				parts.push(String(pts.keys[field]?.[i] ?? ''));
			}
		}
		if (ok) map.set(parts.join('|'), i);
	}
	return map;
}

/**
 * A space's `descriptor-identity → point index` map, keyed only when it is first read: a search's hits projected onto
 * the map, a selection restored, the active point ringed. The map adds each range of points as it arrives and reads
 * nothing until then, so a load with no search keys no point. Measured on the scale reading's 1M read whole: keying the
 * chunks of one showing took 200 of its 366 ms. The points of a range are keyed from the points last added, which an
 * arriving range only extends; a range let go is dropped unkeyed (`without`).
 */
export class KeyIndex {
	#keys = new Map<string, number>();
	#pending: [number, number][] = [];
	#points: AtlasPoints | null = null;

	/** The points `[from, to)` of `pts`, keyed when the index is next read. */
	add(pts: AtlasPoints, from: number, to: number): void {
		this.#points = pts;
		this.#pending.push([from, to]);
	}

	/** This index without the points `[from, to)` (a range let go), and with the
	 *  points `restored` names drawn again in their place; what is still to be keyed stays so. */
	without(from: number, to: number, restored: ReadonlyMap<string, number>): KeyIndex {
		const next = new KeyIndex();
		next.#points = this.#points;
		for (const [f, t] of this.#pending) {
			if (f < Math.min(t, from)) next.#pending.push([f, Math.min(t, from)]);
			if (Math.max(f, to) < t) next.#pending.push([Math.max(f, to), t]);
		}
		for (const [key, i] of this.#keys) if (i < from || i >= to) next.#keys.set(key, i);
		for (const [key, i] of restored) if (!next.#keys.has(key)) next.#keys.set(key, i);
		return next;
	}

	get(key: string): number | undefined {
		return this.#keyed().get(key);
	}

	/** The keys of the points `indices` (keying what is still to be keyed). */
	keysOf(indices: ReadonlySet<number>): string[] {
		const keys: string[] = [];
		for (const [key, i] of this.#keyed()) if (indices.has(i)) keys.push(key);
		return keys;
	}

	/** Whether any point is (or is to be) keyed, without keying them. */
	get empty(): boolean {
		return this.#keys.size === 0 && this.#pending.length === 0;
	}

	#keyed(): Map<string, number> {
		const points = this.#points;
		if (points)
			for (const [from, to] of this.#pending.splice(0)) buildKeyIndex(points, from, to, this.#keys);
		return this.#keys;
	}
}

// `hitKey` lives in `#lib/explore/utils.ts` (single source); re-exported here so atlas
// consumers keep importing it alongside `buildKeyIndex`. Its descriptor-identity
// shape must stay in lock-step with `buildKeyIndex` above.
export { hitKey };

/** The codes, among a colour mode's `labels`, of the categories `hidden` names by label; `labels` is null for the
 *  cluster mode, whose label is a cluster's id as text (`-1` its noise). */
export function hiddenCodesOf(
	hidden: ReadonlySet<string>,
	labels: readonly string[] | null,
): Set<number> {
	const codes = new Set<number>();
	if (labels === null) for (const label of hidden) codes.add(Number(label));
	else labels.forEach((label, code) => hidden.has(label) && codes.add(code));
	return codes;
}

/** The label the category `code` of a colour mode's `labels` is hidden by (null labels: the cluster mode). */
export function hiddenLabelOf(code: number, labels: readonly string[] | null): string {
	return labels === null ? String(code) : (labels[code] ?? '');
}

/** Shared sentinel for colour modes with nothing hidden. The store always
 *  reassigns the Map (never this Set), so a plain frozen-by-contract empty Set
 *  is safe to hand out — callers only ever read `.size` / `.has`. */
const EMPTY: ReadonlySet<string> = new Set<string>();

class CrossFilter {
	// All collection fields are `$state.raw` — every mutator below REPLACES the
	// collection (never mutates in place), so raw both works and documents the
	// replace-don't-mutate contract.
	/** Point indices the user picked on the map (untruncated — drives dimming). */
	selectedIds = $state.raw<Set<number>>(new Set());
	/** Point indices of the current search+facet results; null ⇒ no active filter. */
	filteredIds = $state.raw<Set<number> | null>(null);
	/** The item whose neighbours are listed and theirs, nearest first, by descriptor identity ({@link hitKey}): the map
	 *  joins them to it and dims every other point, over whatever the filter and the selection leave lit. Null while no
	 *  list of neighbours is in front. */
	near = $state.raw<{ of: string; keys: readonly string[] } | null>(null);
	/** Which projection the map is showing; the page may read it to fetch per space. */
	space = $state<AtlasSpace>('text');
	/** What the reader chose to colour the points by, kept from one dataset to the next: a map whose points hold none of it
	 *  colours them by the first it offers (`AtlasMap.svelte`). */
	colorBy = $state<ColorBy>('cluster');
	/** The dataset whose map draws its points as their pictures where they are large enough on screen (#45), or
	 *  null: off by default, for one dataset at a time, and part of that dataset's address and saved views. */
	picturesFor = $state<string | null>(null);

	/** Whether `dataset`'s map draws pictures. */
	picturesOn(dataset: string): boolean {
		return this.picturesFor === dataset;
	}

	/** Turn `dataset`'s pictures on or off; another dataset's are off either way. */
	setPictures(dataset: string, on: boolean): void {
		this.picturesFor = on ? dataset : null;
	}
	/** Where the pictures are drawn: at their cells' centres (the default) or at their points; part of the address and
	 *  the saved views beside the switch. */
	picturePlacement = $state<ThumbPlacement>('grid');
	/** Whether the maps draw the density under their points, where there are enough of them. */
	density = $state(true);
	/** Per-colour-mode hidden categories, by their label (a cluster's id as text, `-1` its noise; a channel's value), not
	 *  their code: a channel's codes are given in the order its labels arrive, which differs between two assemblies of
	 *  the same points (chunks arriving in another order), so a code would name another category in the next. Keyed by
	 *  ColorBy; recoloured to background on the map. */
	hiddenByMode = $state.raw<Map<ColorBy, Set<string>>>(new Map());

	/** Descriptor-identity → index for the CURRENT space (rebuilt on space swap). */
	keyToIndex = $state.raw<KeyIndex>(new KeyIndex());

	get hasSelection(): boolean {
		return this.selectedIds.size > 0;
	}
	get hasFilter(): boolean {
		return this.filteredIds !== null;
	}
	/** The labels hidden in the colour mode `mode` (shared EMPTY set if none). */
	hiddenIn(mode: ColorBy): ReadonlySet<string> {
		return this.hiddenByMode.get(mode) ?? EMPTY;
	}

	// ── setters ──────────────────────────────────────────────────────────────

	/** Project a search's hits to point indices via the current key→index map, read from the hits' key columns. */
	setFilteredFromHits(hits: Rows): void {
		this.#hits = hits;
		const map = this.keyToIndex;
		const next = new Set<number>();
		for (const key of rowKeysOf(hits)) {
			const i = map.get(key);
			if (i !== undefined) next.add(i);
		}
		this.filteredIds = next;
	}

	/** Clear the search→map filter (back to the whole corpus). */
	clearFilter(): void {
		this.#hits = null;
		this.filteredIds = null;
	}

	/** Replace the map selection with an explicit FULL index set (no truncation). */
	setSelectedIndices(idx: readonly number[]): void {
		this.#selectedKeys = null;
		this.selectedIds = new Set(idx);
	}

	clearSelection(): void {
		this.#selectedKeys = null;
		if (this.selectedIds.size > 0) this.selectedIds = new Set();
	}

	/** Select every point in a cluster — a first-class lasso-equivalent.
	 *  `clusters` is `ArrayLike<number>` (an `Int32Array` from the points payload). */
	selectCluster(clusterId: number, clusters: ArrayLike<number>): void {
		this.#selectedKeys = null;
		const next = new Set<number>();
		for (let i = 0; i < clusters.length; i++) {
			if (clusters[i] === clusterId) next.add(i);
		}
		this.selectedIds = next;
	}

	setSpace(s: AtlasSpace): void {
		this.space = s;
	}

	/** Toggle a category's visibility on the map in the colour mode `mode`, by its label
	 *  (reassigns Set + Map so reactivity fires). */
	toggleHidden(mode: ColorBy, label: string): void {
		const next = new Set(this.hiddenIn(mode));
		if (next.has(label)) next.delete(label);
		else next.add(label);
		const nextMap = new Map(this.hiddenByMode);
		if (next.size > 0) nextMap.set(mode, next);
		else nextMap.delete(mode); // keep the map clean → getter falls back to EMPTY
		this.hiddenByMode = nextMap;
	}

	/** Un-hide every category in the colour mode `mode`. */
	showAll(mode: ColorBy): void {
		if (!this.hiddenByMode.has(mode)) return;
		const nextMap = new Map(this.hiddenByMode);
		nextMap.delete(mode);
		this.hiddenByMode = nextMap;
	}

	/** Forget the points `[from, to)`, given up by the map (a sampled space's detail the view left): no key names them,
	 *  and the selection and the filter no longer hold them, so the indices may be given to other points. A key one of
	 *  them named is named again by `restored` (the sample's points drawn again in their place). */
	forgetRange(from: number, to: number, restored: Map<string, number>): void {
		this.keyToIndex = this.keyToIndex.without(from, to, restored);
		const outside = (ids: Set<number>): Set<number> =>
			new Set([...ids].filter((i) => i < from || i >= to));
		if ([...this.selectedIds].some((i) => i >= from && i < to))
			this.selectedIds = outside(this.selectedIds);
		if (this.filteredIds !== null) this.filteredIds = outside(this.filteredIds);
	}

	/** Which dataset's space the selection indexes, so the same points loaded again keep it. */
	#universe: string | null = null;
	/** The assembly the indices are of: another one of the same universe (a table version found again, a manifest the
	 *  store let go and read again) lays the same rows at other indices. */
	#layout: object | null = null;
	/** The selection's rows by their identity keys, kept while a selection made in one assembly is projected onto
	 *  another, whose points arrive chunk by chunk; null once the reader picks again. */
	#selectedKeys: string[] | null = null;

	/** The hits the filter was projected from, so points of the same universe that arrive later are projected too. */
	#hits: Rows | null = null;

	/** Reset everything tied to the loaded universe (`universe`, the dataset and space the points are of)
	 *  when it changes. The same points loaded again (a panel remounted by the dock when it is moved,
	 *  maximized or popped out) keep the selection, the filter and what is hidden. */
	resetForSpace(keyToIndex: KeyIndex, universe: string, layout: object): void {
		const before = this.keyToIndex;
		this.keyToIndex = keyToIndex;
		if (this.#universe === universe) {
			// The same rows laid out afresh: the selection is carried by their keys, not their old indices.
			if (layout !== this.#layout && this.#selectedKeys === null && this.selectedIds.size > 0)
				this.#selectedKeys = before.keysOf(this.selectedIds);
			this.#layout = layout;
			if (this.#selectedKeys !== null) {
				const next = new Set<number>();
				for (const key of this.#selectedKeys) {
					const i = keyToIndex.get(key);
					if (i !== undefined) next.add(i);
				}
				this.selectedIds = next;
			}
			// More of the same points (a chunk arrived): the filter holds the ones of them the search found.
			if (this.#hits && this.filteredIds !== null) this.setFilteredFromHits(this.#hits);
			return;
		}
		this.#universe = universe;
		this.#layout = layout;
		this.#selectedKeys = null;
		this.selectedIds = new Set();
		this.#hits = null;
		this.filteredIds = null;
		this.hiddenByMode = new Map();
	}
}

/** The singleton, imported by every map and its page so they lock-step. A module and not a component's
 *  state, because the dock remounts a panel it moves or pops out (the dock's first invariant); the app
 *  renders only in the browser, so one module instance is one reader's. */
export const crossFilter = new CrossFilter();
