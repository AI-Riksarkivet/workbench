/**
 * What a reader has done to a map, and what its app asks of it: an {@link AtlasState} a map, made and kept by whoever
 * draws the map, so two maps on a page share nothing and one that is mounted again (a panel moved in a dock) finds what
 * it left. Over one universe of points, by their index (an index costs no text on the path that recolours them):
 *
 *   - `matches`: the points an app's filter finds, told by their keys ({@link AtlasState.setFilter}) or by their row ids
 *     ({@link AtlasState.setFilterRows}); null: none is on. The rest are dimmed, or not drawn at all (`only`);
 *   - `selectedIds`: what of the reader's last gesture (a lasso, or a category of the legend) is seen;
 *   - `near`: while an item's neighbours are listed, they and it alone are lit, over both.
 *
 * A point either leaves out is dimmed. What a gesture picked is kept whole, and what is selected is derived from it: the
 * points of it that the filter finds and that no hidden category holds, whichever came first. So what the map lights,
 * counts and hands on as selected are the same points, and a filter removed, or a category shown again, gives back what it
 * left out. A key is the text {@link keyOf} makes of a point's identity.
 */
import { keyOf, standsOf, type DictColumn, type Identity, type Points } from './points.ts';

/** Colour channel for the scatter (legend + per-point recolour). `cluster` and
 *  `none` are special; any other value names one of the points' channels or numbers. */
export type ColorBy = 'cluster' | 'none' | (string & {});

/**
 * A space's `key → point index` map: a search's hits projected onto the map, a selection restored, the active point
 * ringed. A key is a text, and making one of every point held the page a third of a second at a million, so only those of the groups
 * asked about are made ({@link Points.grouping}: a document's points): the points of each group are a chain of indices
 * (`#last`, `#before`), and a group's own keys are made when one of them is first looked up. Points in no groups are one.
 * The points are chained when the index is first read, so a load nothing is looked up in chains none; an arriving range
 * only extends the points last added; a range let go is dropped (`without`). Of two points of a
 * group with one key the one added last is found.
 */
export class KeyIndex {
	#points: Points | null = null;
	/** The ranges held, in the order they were added, and how many of them are chained. */
	#ranges: [number, number][] = [];
	#chained = 0;
	/** The point of each group chained last, and the one of its group chained before each point, both one past the index:
	 *  0 is none. */
	#last = new Uint32Array();
	#before = new Uint32Array();
	/** The keys made so far, and the groups they are of. */
	#keys = new Map<string, number>();
	#made = new Set<number>();
	/** Points drawn again in place of ones let go, by key: found where no range holds the key. */
	#restored = new Map<string, number>();

	/** The points `[from, to)` of `pts`, chained when the index is next read. */
	add(pts: Points, from: number, to: number): void {
		this.#points = pts;
		this.#ranges.push([from, to]);
	}

	/** This index without the points `[from, to)` (a range let go), and with those `restored` of `pts` drawn again in
	 *  their place. */
	without(from: number, to: number, pts: Points, restored: Iterable<number>): KeyIndex {
		const next = new KeyIndex();
		next.#points = this.#points;
		for (const [f, t] of this.#ranges) {
			if (f < Math.min(t, from)) next.#ranges.push([f, Math.min(t, from)]);
			if (Math.max(f, to) < t) next.#ranges.push([Math.max(f, to), t]);
		}
		for (const [key, i] of this.#restored) if (i < from || i >= to) next.#restored.set(key, i);
		for (const i of restored) {
			const identity = pts.identity(i);
			if (identity !== null && !next.#restored.has(keyOf(identity)))
				next.#restored.set(keyOf(identity), i);
		}
		return next;
	}

	get(key: string): number | undefined {
		const points = this.#points;
		if (points !== null) {
			this.#chain(points);
			for (const group of points.grouping?.of(key) ?? [0])
				if (!this.#made.has(group)) this.#make(points, group);
		}
		return this.#keys.get(key) ?? this.#restored.get(key);
	}

	/** The key of each of the points `places`, none for one that has none. */
	keysOf(places: Int32Array): (string | undefined)[] {
		return Array.from(places, (i) => this.#keyAt(i));
	}

	#keyAt(i: number): string | undefined {
		const identity = this.#points?.identity(i) ?? null;
		return identity === null ? undefined : keyOf(identity);
	}

	/** Chain the ranges added since the index was last read; a point of a group whose keys are made gets its own. */
	#chain(points: Points): void {
		if (this.#chained === this.#ranges.length) return;
		const groups = points.grouping?.groups;
		if (this.#before.length < points.count) this.#before = grownTo(this.#before, points.count);
		for (; this.#chained < this.#ranges.length; this.#chained++) {
			const [from, to] = this.#ranges[this.#chained]!;
			for (let i = from; i < to; i++) {
				const group = groups === undefined ? 0 : groups[i]!;
				if (group < 0) continue;
				if (group >= this.#last.length) this.#last = grownTo(this.#last, (group + 1) * 2);
				this.#before[i] = this.#last[group]!;
				this.#last[group] = i + 1;
				if (!this.#made.has(group)) continue;
				const key = this.#keyAt(i);
				if (key !== undefined) this.#keys.set(key, i);
			}
		}
	}

	#make(points: Points, group: number): void {
		this.#made.add(group);
		for (let at = this.#last[group] ?? 0; at > 0; at = this.#before[at - 1]!) {
			const identity = points.identity(at - 1);
			if (identity === null) continue;
			const key = keyOf(identity);
			if (!this.#keys.has(key)) this.#keys.set(key, at - 1);
		}
	}
}

function grownTo(values: Uint32Array<ArrayBuffer>, length: number): Uint32Array<ArrayBuffer> {
	const grown = new Uint32Array(length);
	grown.set(values);
	return grown;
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
	/** What names each, of a map drawn from a sample, which may hold it no more; null for any other. */
	identities: Identity[] | null;
	/** The version of the table they were read at, where the points say one. */
	version: string | undefined;
	cluster: Int32Array | null;
	channels: Record<string, DictColumn>;
}

/** Those of `from`'s points that `places` names. */
function pickOf(
	from: Omit<Picked, 'rowids' | 'identities'> & {
		rowids: ArrayLike<number> | null;
		identities: ((place: number) => Identity) | null;
	},
	places: ArrayLike<number>,
): Picked {
	const of = (codes: Int32Array): Int32Array => Int32Array.from(places, (i) => codes[i]!);
	const { rowids, cluster, identities } = from;
	return {
		version: from.version,
		stands: Float32Array.from(places, (i) => from.stands[i]!),
		rowids: rowids && Array.from(places, (i) => rowids[i]!),
		identities: identities && Array.from(places, identities),
		cluster: cluster && of(cluster),
		channels: Object.fromEntries(
			Object.entries(from.channels).map(([name, { codes, labels }]) => [
				name,
				{ codes: of(codes), labels },
			]),
		),
	};
}

/** What one gesture picked, whatever a filter or a hidden category leaves out of it. */
interface Gesture {
	/** Its points, row by row, as they were when it was made. */
	readonly points: Picked;
	/** The group of the legend it picked, by its label in the colouring `by`; null for a lasso. */
	readonly group: { by: ColorBy; label: string } | null;
}

/** What `of` says of each of `rows`, the first `most` that it says anything of. */
function firstOf<T>(
	most: number,
	rows: readonly number[],
	of: (row: number) => T | null | undefined,
): T[] {
	const said: T[] = [];
	for (const row of rows) {
		if (said.length >= most) break;
		const one = of(row);
		if (one !== null && one !== undefined) said.push(one);
	}
	return said;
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
	/** The reader's last gesture; null before any, and once it is let go of. */
	#gesture = $state.raw<Gesture | null>(null);
	/** Where the map holds each of its points now; -1 for one it holds no more. */
	#places = $state.raw<Int32Array>(new Int32Array());
	/** The points the filter finds; null ⇒ no active filter. */
	matches = $state.raw<Matches | null>(null);
	/** Whether the points the filter leaves out are not drawn at all, in place of dimmed. */
	only = $state(false);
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

	/** The rows of the gesture that are seen, the same list while they are the same rows: what is selected, and what every
	 *  count of it is of. */
	#seen: readonly number[] = [];
	readonly #rows = $derived.by((): readonly number[] => {
		const rows = this.#seenOf(true);
		const same = rows.length === this.#seen.length && rows.every((row, i) => row === this.#seen[i]);
		if (!same) this.#seen = rows;
		return this.#seen;
	});
	/** Those of the points held now that are selected, by their places (untruncated: it drives the dimming). A map drawn from
	 *  a sample holds fewer of them, or none, once its view has moved: how many are selected is {@link selectedCount}. */
	readonly selectedIds = $derived.by((): ReadonlySet<number> => {
		const places = this.#places;
		return new Set(this.#rows.map((row) => places[row]!).filter((place) => place >= 0));
	});
	/** What is selected, as it was when it was picked, the same while the selection is; null while nothing is. */
	readonly picked = $derived.by((): Picked | null => {
		const [gesture, rows] = [this.#gesture, this.#rows];
		if (gesture === null || rows.length === 0) return null;
		const { points } = gesture;
		if (rows.length === points.stands.length) return points;
		const { identities } = points;
		return pickOf({ ...points, identities: identities && ((row) => identities[row]!) }, rows);
	});
	/** The group of the legend whose points are selected, by its label in the colouring `by`; null for a selection made
	 *  otherwise. */
	readonly pickedGroup = $derived(this.#rows.length > 0 ? (this.#gesture?.group ?? null) : null);
	/** Names the gesture the selection is of, whatever is left out of it: another gesture is another. */
	get gesture(): object | null {
		return this.#gesture;
	}
	/** How many points are selected, wherever the view of the map is now. */
	get selectedCount(): number {
		return this.#rows.length;
	}
	get hasSelection(): boolean {
		return this.selectedCount > 0;
	}
	/** The labels hidden in the colour mode `mode` (shared EMPTY set if none). */
	hiddenIn(mode: ColorBy): ReadonlySet<string> {
		return this.hiddenByMode.get(mode) ?? EMPTY;
	}

	// ── setters ──────────────────────────────────────────────────────────────

	/** Leave lit the points `keys` name, those that arrive later included. */
	setFilter(keys: readonly string[]): void {
		this.#filter = { keys: new Set(keys) };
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

	/** Pick the points `idx` in place of what was picked, all of them but those that have not arrived. */
	setSelectedIndices(
		idx: readonly number[],
		group: { by: ColorBy; label: string } | null = null,
	): void {
		const { points } = this;
		if (points === null) return;
		const { loaded } = points;
		const places = Int32Array.from(loaded ? idx.filter((i) => loaded[i] === 1) : idx);
		const from = {
			version: points.version,
			identities: points.sample ? (i: number) => points.identity(i)! : null,
			stands: standsOf(points),
			rowids: points.rowid ?? null,
			cluster: points.cluster ?? null,
			channels: points.channels ?? {},
		};
		const picked = pickOf(from, places);
		this.#keys = picked.identities?.map(keyOf) ?? null;
		this.#places = places;
		this.#gesture = places.length > 0 ? { points: picked, group } : null;
	}

	/** The rows of the gesture that no hidden category holds, and, where `filtered`, that the filter finds. Each is judged by
	 *  what it was picked as, which outlives its place on the map: the codes it had, its row id or its key. */
	#seenOf(filtered: boolean): number[] {
		const gesture = this.#gesture;
		if (gesture === null) return [];
		const { stands, cluster, channels } = gesture.points;
		const ofHidden = this.#hiddenAmong(cluster, channels);
		const mask = filtered ? (this.matches?.mask ?? null) : null;
		const [filter, keys, places] = [this.#filter, this.#keys, this.#places];
		const rowidOf = this.#rowidOf();
		const found = (row: number): boolean => {
			if (mask === null || filter === null) return true;
			if ('has' in filter) {
				const rowid = rowidOf?.(row);
				return rowid !== undefined && filter.has(rowid);
			}
			// Told by no key, it is of a map whose points keep their places.
			if (keys === null) return mask[places[row]!] === 1;
			const key = keys[row];
			return key !== undefined && filter.keys.has(key);
		};
		return [...stands.keys()].filter((row) => !ofHidden?.(row) && found(row));
	}

	/** The row id of each point the gesture picked, by its row there: as the map holds it now, else as it was picked, but for
	 *  one told of another version of the table, which may be another row's by now. Null where the points carry none. */
	#rowidOf(): ((row: number) => number | undefined) | null {
		const [picked, places, points] = [this.#gesture?.points, this.#places, this.points];
		const now = points?.rowid;
		if (!picked || !now) return null;
		const told = picked.version === points.version ? picked.rowids : null;
		return (row) => {
			const place = places[row]!;
			const rowid = place >= 0 ? now[place] : told?.[row];
			return Number.isFinite(rowid) ? rowid : undefined;
		};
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
		this.#keys = null;
		this.#places = new Int32Array();
		this.#gesture = null;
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
		const [places, told] = [this.#places, this.#gesture?.points.identities];
		return firstOf(most, this.#rows, (row) =>
			places[row]! >= 0 ? this.points?.identity(places[row]!) : told?.[row],
		);
	}

	/** The row ids of the points selected, the first `most` of them; null where the points carry none. */
	selectedRowids(most = Infinity): number[] | null {
		if (!this.points?.rowid) return null;
		return firstOf(most, this.#rows, this.#rowidOf() ?? (() => undefined));
	}

	/** The row ids of the points the gesture picked that no hidden category holds, whether the filter finds them or not; null
	 *  where they carry none. */
	gestureRowids(): number[] | null {
		const rowidOf = this.#rowidOf();
		return rowidOf && firstOf(Infinity, this.#seenOf(false), rowidOf);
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
	 *  so the indices may be given to other points once the rest are shown ({@link resetForSpace}); what was picked of them
	 *  stays picked. A key one of them named is named again by those `restored` of `points` (the sample's, drawn again in
	 *  their place). */
	forgetRange(from: number, to: number, points: Points, restored: Iterable<number>): void {
		this.keyToIndex = this.keyToIndex.without(from, to, points, restored);
	}

	/** Which points the selection indexes, so the same points loaded again keep it. */
	#universe: string | null = null;
	/** The assembly the indices are of: another one of the same universe (a table version found again, a manifest the
	 *  store let go and read again) lays the same rows at other indices. */
	#layout: object | null = null;
	/** The gesture's points by their identity keys, row by row, where their places do not tell them: of a map drawn from a
	 *  sample, whose points come and go with the view, and of a gesture made in one assembly and found in another, whose
	 *  points arrive chunk by chunk. */
	#keys: (string | undefined)[] | null = null;

	/** What the filter finds, so points of the same universe that arrive later are looked for too. */
	#filter: { keys: ReadonlySet<string> } | { has: (rowid: number) => boolean } | null = null;

	/** Reset everything tied to the loaded universe (`universe`, the name of the points' source)
	 *  when it changes. The same points loaded again (a panel remounted by the dock when it is moved,
	 *  maximized or popped out) keep the selection, the filter and what is hidden. */
	resetForSpace(keyToIndex: KeyIndex, universe: string, layout: object): void {
		const before = this.keyToIndex;
		this.keyToIndex = keyToIndex;
		if (this.#universe === universe) {
			// The same rows laid out afresh: what was picked is carried by their keys, not their old indices.
			if (layout !== this.#layout && this.#gesture !== null)
				this.#keys ??= before.keysOf(this.#places);
			this.#layout = layout;
			if (this.#keys !== null)
				this.#places = Int32Array.from(this.#keys, (key) =>
					key === undefined ? -1 : (keyToIndex.get(key) ?? -1),
				);
			// More of the same points (a chunk arrived): the filter holds the ones of them the search found.
			this.#match();
			return;
		}
		this.#universe = universe;
		this.#layout = layout;
		this.clearSelection();
		this.hiddenByMode = new Map();
		// The filter is the app's, over whichever points it draws.
		this.#match();
	}
}
