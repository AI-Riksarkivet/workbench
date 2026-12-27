/**
 * What a reader has done to a map, and what its app asks of it: an {@link AtlasState} a map, made and kept by whoever
 * draws the map, so two maps on a page share nothing and one that is mounted again (a panel moved in a dock) finds what
 * it left. Over one universe of points, by their index (an index costs no text on the path that recolours them):
 *
 *   - `matches`: the points an app's filter finds, told by their keys ({@link AtlasState.setFilter}) or by their row ids
 *     ({@link AtlasState.setFilterRows}); null: none is on. The rest are dimmed, or not drawn at all (`only`);
 *   - `selectedIds`: what the reader picked on the map (a lasso, or a category of the legend);
 *   - `near`: while an item's neighbours are listed, they and it alone are lit, over both.
 *
 * A point either leaves out is dimmed. While a filter is on, only what it finds is selected, however it was picked: by a
 * lasso, from the legend, or before the filter, which then lets go of the rest; so what the map lights, counts and hands
 * on as selected are the same points. A key is the text {@link keyOf} makes of a point's identity.
 */
import { keyOf, standsOf, type DictColumn, type Identity, type Points } from './points.ts';

/** Colour channel for the scatter (legend + per-point recolour). `cluster` and
 *  `none` are special; any other value names one of the points' channels or numbers. */
export type ColorBy = 'cluster' | 'none' | (string & {});

/** Each point's index by its key ({@link keyOf}), those of `[from, to)` added to `map`; one that has not arrived has
 *  none. */
export function buildKeyIndex(
	pts: Points,
	from = 0,
	to: number = pts.x.length,
	map: Map<string, number> = new Map<string, number>(),
): Map<string, number> {
	for (let i = from; i < to; i++) {
		const identity = pts.identity(i);
		if (identity !== null) map.set(keyOf(identity), i);
	}
	return map;
}

/**
 * A space's `key → point index` map, keyed only when it is first read: a search's hits projected onto
 * the map, a selection restored, the active point ringed. The map adds each range of points as it arrives and reads
 * nothing until then, so a load with no search keys no point. Measured on the scale reading's 1M read whole: keying the
 * chunks of one showing took 200 of its 366 ms. The points of a range are keyed from the points last added, which an
 * arriving range only extends; a range let go is dropped unkeyed (`without`).
 */
export class KeyIndex {
	#keys = new Map<string, number>();
	#pending: [number, number][] = [];
	#points: Points | null = null;

	/** The points `[from, to)` of `pts`, keyed when the index is next read. */
	add(pts: Points, from: number, to: number): void {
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

/**
 * The points picked, as they were when they were: what a selection is counted from. A map drawn from a sample holds other
 * points as its view moves, and a selection's numbers are not to move with it.
 */
export interface Picked {
	/** How many of the source's rows each stands for. */
	stands: Float32Array;
	/** Their row ids; null where they carry none. */
	rowids: number[] | null;
	cluster: Int32Array | null;
	channels: Record<string, DictColumn>;
}

/** Those of `from`'s points that `places` names. */
function pickOf(
	from: Omit<Picked, 'rowids'> & { rowids: ArrayLike<number> | null },
	places: ArrayLike<number>,
): Picked {
	const of = (codes: Int32Array): Int32Array => Int32Array.from(places, (i) => codes[i]!);
	const { rowids, cluster } = from;
	return {
		stands: Float32Array.from(places, (i) => from.stands[i]!),
		rowids: rowids && Array.from(places, (i) => rowids[i]!),
		cluster: cluster && of(cluster),
		channels: Object.fromEntries(
			Object.entries(from.channels).map(([name, { codes, labels }]) => [
				name,
				{ codes: of(codes), labels },
			]),
		),
	};
}

/** The points a filter finds: a byte a point, 1 for one it does, and how many they are. */
export interface Matches {
	mask: Uint8Array;
	count: number;
}

/** Shared sentinel for colour modes with nothing hidden. The store always
 *  reassigns the Map (never this Set), so a plain frozen-by-contract empty Set
 *  is safe to hand out — callers only ever read `.size` / `.has`. */
const EMPTY: ReadonlySet<string> = new Set<string>();

export class AtlasState {
	// All collection fields are `$state.raw` — every mutator below REPLACES the
	// collection (never mutates in place), so raw both works and documents the
	// replace-don't-mutate contract.
	/** The points the map shows, as it last had them; null before any. */
	points = $state.raw<Points | null>(null);
	/** Point indices the user picked on the map (untruncated — drives dimming). */
	selectedIds = $state.raw<Set<number>>(new Set());
	/** What was picked, as it was then; null while nothing is, or no points are shown. */
	picked = $state.raw<Picked | null>(null);
	/** The points the filter finds; null ⇒ no active filter. */
	matches = $state.raw<Matches | null>(null);
	/** Whether the points the filter leaves out are not drawn at all, in place of dimmed. */
	only = $state(false);
	/** The group of the legend whose points the reader selected, by its label in the colouring `by`; null for a selection made
	 *  otherwise. */
	pickedGroup = $state.raw<{ by: ColorBy; label: string } | null>(null);
	/** The item whose neighbours are listed and theirs, nearest first, by key: the map
	 *  joins them to it and dims every other point, over whatever the filter and the selection leave lit. Null while no
	 *  list of neighbours is in front. */
	near = $state.raw<{ of: string; keys: readonly string[] } | null>(null);
	/** What the reader chose to colour the points by, kept from one set of points to the next; null while they chose none. A
	 *  map whose points hold none of it colours them by the first it offers (`AtlasMap.svelte`). */
	colorBy = $state<ColorBy | null>(null);
	/** What the map colours its points by now, told by the map. */
	colouredBy = $state<ColorBy>('none');
	/** Per-colour-mode hidden categories, by their label (a cluster's id as text, `-1` its noise; a channel's value), not
	 *  their code: a channel's codes are given in the order its labels arrive, which differs between two assemblies of
	 *  the same points (chunks arriving in another order), so a code would name another category in the next. Keyed by
	 *  ColorBy; recoloured to background on the map. */
	hiddenByMode = $state.raw<Map<ColorBy, Set<string>>>(new Map());

	/** Key → index of the points shown. */
	keyToIndex = $state.raw<KeyIndex>(new KeyIndex());

	get hasSelection(): boolean {
		return this.selectedIds.size > 0;
	}
	/** The labels hidden in the colour mode `mode` (shared EMPTY set if none). */
	hiddenIn(mode: ColorBy): ReadonlySet<string> {
		return this.hiddenByMode.get(mode) ?? EMPTY;
	}

	// ── setters ──────────────────────────────────────────────────────────────

	/** Leave lit the points `keys` name, those that arrive later included. */
	setFilter(keys: readonly string[]): void {
		this.#filter = { keys };
		this.#match();
	}

	/** Leave lit the points whose row id `has` says the filter finds, those that arrive later included: a filter that finds
	 *  hundreds of thousands is a set of numbers, not of keys. */
	setFilterRows(has: (rowid: number) => boolean): void {
		this.#filter = { has };
		this.#match();
	}

	/** Clear the filter (back to every point). */
	clearFilter(): void {
		this.#filter = null;
		this.matches = null;
	}

	/** Which of the points held now the filter finds. */
	#match(): void {
		const [filter, points] = [this.#filter, this.points];
		if (filter === null || points === null) {
			this.matches = null;
			return;
		}
		const mask = new Uint8Array(points.count);
		let count = 0;
		if ('keys' in filter) {
			for (const key of filter.keys) {
				const i = this.keyToIndex.get(key);
				if (i === undefined || mask[i] === 1) continue;
				mask[i] = 1;
				count += 1;
			}
		} else {
			const { rowid, loaded } = points;
			if (rowid)
				for (let i = 0; i < points.count; i++)
					if ((!loaded || loaded[i] === 1) && filter.has(rowid[i]!)) {
						mask[i] = 1;
						count += 1;
					}
		}
		this.matches = { mask, count };
	}

	/** Replace the map selection with an explicit FULL index set (no truncation), but for the points not seen: those that
	 *  have not arrived, those of a category hidden, and those a filter leaves out. */
	setSelectedIndices(
		idx: readonly number[],
		group: { by: ColorBy; label: string } | null = null,
	): void {
		const { points } = this;
		const loaded = points?.loaded;
		const hidden = points && this.#hiddenAmong(points.cluster ?? null, points.channels ?? {});
		const found = this.matches?.mask ?? null;
		const seen = idx.filter(
			(i) => (!loaded || loaded[i] === 1) && !hidden?.(i) && (found === null || found[i] === 1),
		);
		this.pickedGroup = seen.length > 0 ? group : null;
		this.#selectedKeys = null;
		this.selectedIds = new Set(seen);
		this.#pickedIds = this.selectedIds;
		this.picked =
			points && seen.length > 0
				? pickOf(
						{
							stands: standsOf(points),
							rowids: points.rowid ?? null,
							cluster: points.cluster ?? null,
							channels: points.channels ?? {},
						},
						seen,
					)
				: null;
	}

	/** Take out of the selection what it no longer holds, the points of a category hidden and those the filter leaves out;
	 *  whether any was. */
	dropHidden(): boolean {
		const { points, picked } = this;
		if (!points || picked === null) return false;
		const ofHidden = this.#hiddenAmong(picked.cluster, picked.channels);
		const { mask } = this.matches ?? { mask: null };
		if (ofHidden === null && mask === null) return false;
		const places = this.#pickedIds === null ? null : [...this.#pickedIds];
		const filter = this.#filter;
		/** Whether the filter leaves out what was picked as `row`: by its row id, which outlives its place on the map. */
		const leftOut = (row: number): boolean => {
			if (mask === null || filter === null) return false;
			if ('has' in filter && picked.rowids) return !filter.has(picked.rowids[row]!);
			return places !== null && mask[places[row]!] !== 1;
		};
		const gone = (row: number): boolean => ofHidden?.(row) === true || leftOut(row);
		// A point is judged by the codes it was picked with, which a sample's has no more once its chunk is drawn; one of a
		// selection laid out afresh, by those it has now.
		const hidden = new Set<number>();
		const kept: number[] = [];
		if (this.#pickedIds === null) {
			const now = this.#hiddenAmong(points.cluster ?? null, points.channels ?? {});
			for (const i of this.selectedIds)
				if (now?.(i) || (mask !== null && mask[i] !== 1)) hidden.add(i);
		} else {
			let row = 0;
			for (const i of this.#pickedIds) {
				if (gone(row++)) hidden.add(i);
				else kept.push(i);
			}
		}
		const rows = Array.from(picked.stands.keys()).filter((row) => !gone(row));
		const left = [...this.selectedIds].filter((i) => !hidden.has(i));
		if (rows.length === picked.stands.length && left.length === this.selectedIds.size) return false;
		this.#selectedKeys = null;
		this.selectedIds = new Set(left);
		this.picked = left.length > 0 ? pickOf(picked, rows) : null;
		if (this.#pickedIds !== null) this.#pickedIds = new Set(kept);
		return true;
	}

	/** Which of points with these codes are of a category hidden in the colours drawn; null where none is. */
	#hiddenAmong(
		cluster: Int32Array | null,
		channels: Record<string, DictColumn>,
	): ((i: number) => boolean) | null {
		const mode = this.colouredBy;
		const labels = this.hiddenIn(mode);
		if (labels.size === 0) return null;
		const channel = mode === 'cluster' ? null : (channels[mode] ?? null);
		const codes = mode === 'cluster' ? cluster : (channel?.codes ?? null);
		if (codes === null) return null;
		const hidden = hiddenCodesOf(labels, channel?.labels ?? null);
		return (i) => hidden.has(codes[i]!);
	}

	clearSelection(): void {
		this.#selectedKeys = null;
		this.picked = null;
		this.pickedGroup = null;
		if (this.selectedIds.size > 0) this.selectedIds = new Set();
	}

	/** Select every point in a cluster — a first-class lasso-equivalent.
	 *  `clusters` is `ArrayLike<number>` (an `Int32Array` from the points payload). */
	selectCluster(clusterId: number, clusters: ArrayLike<number>): void {
		const next: number[] = [];
		for (let i = 0; i < clusters.length; i++) if (clusters[i] === clusterId) next.push(i);
		this.setSelectedIndices(next);
	}

	/** What names the points selected, the first `most` of them. An index names a point only while the map holds it (a
	 *  table drawn from its sample gives one to another point as the view moves), so a selection that is kept, sent or
	 *  compared is kept as these. */
	selectedIdentities(most = Infinity): Identity[] {
		const named: Identity[] = [];
		for (const i of this.selectedIds) {
			if (named.length >= most) break;
			const identity = this.points?.identity(i);
			if (identity) named.push(identity);
		}
		return named;
	}

	/** The row ids of the points selected, the first `most` of them; null where the points carry none. */
	selectedRowids(most = Infinity): number[] | null {
		const rowids = this.points?.rowid;
		if (!rowids) return null;
		const ids: number[] = [];
		for (const i of this.selectedIds) {
			if (ids.length >= most) break;
			const id = rowids[i];
			if (id !== undefined && Number.isFinite(id)) ids.push(id);
		}
		return ids;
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
	 *  and the selection no longer holds them, so the indices may be given to other points. A key one of
	 *  them named is named again by `restored` (the sample's points drawn again in their place). */
	forgetRange(from: number, to: number, restored: Map<string, number>): void {
		this.keyToIndex = this.keyToIndex.without(from, to, restored);
		const outside = (ids: Set<number>): Set<number> =>
			new Set([...ids].filter((i) => i < from || i >= to));
		if ([...this.selectedIds].some((i) => i >= from && i < to))
			this.selectedIds = outside(this.selectedIds);
	}

	/** Which points the selection indexes, so the same points loaded again keep it. */
	#universe: string | null = null;
	/** The indices `picked` was made of, row by row; null once the points are laid out afresh. */
	#pickedIds: Set<number> | null = null;
	/** The assembly the indices are of: another one of the same universe (a table version found again, a manifest the
	 *  store let go and read again) lays the same rows at other indices. */
	#layout: object | null = null;
	/** The selection's rows by their identity keys, kept while a selection made in one assembly is projected onto
	 *  another, whose points arrive chunk by chunk; null once the reader picks again. */
	#selectedKeys: string[] | null = null;

	/** What the filter finds, so points of the same universe that arrive later are looked for too. */
	#filter: { keys: readonly string[] } | { has: (rowid: number) => boolean } | null = null;

	/** Reset everything tied to the loaded universe (`universe`, the name of the points' source)
	 *  when it changes. The same points loaded again (a panel remounted by the dock when it is moved,
	 *  maximized or popped out) keep the selection, the filter and what is hidden. */
	resetForSpace(keyToIndex: KeyIndex, universe: string, layout: object): void {
		const before = this.keyToIndex;
		this.keyToIndex = keyToIndex;
		if (this.#universe === universe) {
			// The same rows laid out afresh: the selection is carried by their keys, not their old indices.
			if (layout !== this.#layout && this.#selectedKeys === null && this.selectedIds.size > 0)
				this.#selectedKeys = before.keysOf(this.selectedIds);
			if (layout !== this.#layout) this.#pickedIds = null;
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
			this.#match();
			return;
		}
		this.#universe = universe;
		this.#layout = layout;
		this.#selectedKeys = null;
		this.selectedIds = new Set();
		this.picked = null;
		this.pickedGroup = null;
		this.hiddenByMode = new Map();
		// The filter is the app's, over whichever points it draws.
		this.#match();
	}
}
