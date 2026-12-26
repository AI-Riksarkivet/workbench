/**
 * What a selection is like beside all the points, the pure part: how many of it, and of all, are in each group of a
 * category, and how a number's values are spread over both. `Statistics.svelte` draws it.
 */

import type { Picked } from './atlas-state.svelte.ts';

/** A bound that left rows out of a {@link Distribution}. */
export type Bound = 'rows' | 'bytes' | 'seconds';

/**
 * How a column's values are spread, as `lance_atlas.Distribution` answers it: a number's over equal steps of its range
 * (`edges`, one more than `counts`), a text's by its most frequent values.
 */
export interface Distribution {
	column: string;
	kind: 'number' | 'category';
	/** Whether the column holds whole numbers, so that a step up to 8 ends with 7. */
	whole: boolean;
	edges: readonly number[];
	/** The least and the greatest number read; null where none was. */
	least: number | null;
	greatest: number | null;
	categories: readonly string[];
	counts: readonly number[];
	/** The values in no step or category counted here. */
	others: number;
	/** The rows with no value. */
	missing: number;
	/** The rows counted, and those asked of. */
	read: number;
	rows: number;
	/** The rows selected that the table holds no more. */
	gone: number;
	/** The bounds that left rows out. */
	cut: readonly Bound[];
}

/** Reads how `column` is spread: over all the points, or over the rows `selected` names, evenly spaced among the `of`
 *  there are, counted in the steps of `like`. */
export type ReadDistribution = (
	column: string,
	selected: { rowids: readonly number[]; of: number; like: Distribution } | null,
	signal: AbortSignal,
) => Promise<Distribution>;

/** How many equal steps a number's range is counted in, as `lance_atlas` counts one. */
const STEPS = 32;

/** The spread of a number the page holds itself, for points no table is asked of: a value a point, each point named by
 *  its `rowid`. One that is not finite is no value. */
export function spreadHeld(rowid: ArrayLike<number>, values: ArrayLike<number>): ReadDistribution {
	let placed: Map<number, number> | null = null;
	return (column, selected) => {
		placed ??= new Map(Array.from(rowid, (id, i): [number, number] => [id, i]));
		const asked =
			selected === null ? values : selected.rowids.map((id) => values[placed!.get(id) ?? -1]);
		const known = Array.from(asked).filter((v): v is number => Number.isFinite(v));
		const whole = selected?.like.whole ?? known.every(Number.isInteger);
		const edges = selected === null ? edgesOf(known, whole) : selected.like.edges;
		const counts = Array.from({ length: Math.max(0, edges.length - 1) }, () => 0);
		const [low, high] = [edges[0] ?? 0, edges.at(-1) ?? 0];
		for (const v of known) {
			const at = Math.floor(((v - low) / (high - low || 1)) * counts.length);
			counts[Math.min(at, counts.length - 1)]! += 1;
		}
		const rows = selected?.of ?? asked.length;
		return Promise.resolve({
			column,
			kind: 'number',
			whole,
			edges,
			...extremes(known),
			categories: [],
			counts,
			others: 0,
			missing: asked.length - known.length,
			read: asked.length,
			rows,
			gone: 0,
			cut: rows > asked.length ? ['rows'] : [],
		});
	};
}

/** The least and the greatest of `values`, a loop since a spread of a million arguments is more than a call takes. */
function extremes(values: readonly (number | null)[]): Pick<Distribution, 'least' | 'greatest'> {
	let [least, greatest] = [Infinity, -Infinity];
	for (const v of values) {
		if (v === null) continue;
		if (v < least) least = v;
		if (v > greatest) greatest = v;
	}
	return least <= greatest ? { least, greatest } : { least: null, greatest: null };
}

/** The edges of equal steps over `known`: of whole numbers where it is `whole`, so that no step holds more of them than
 *  the next by where its edges fall. */
function edgesOf(known: readonly number[], whole: boolean): number[] {
	const { least: low, greatest: high } = extremes(known);
	if (low === null || high === null) return [];
	if (!whole && low === high) return [low, high];
	const width = whole ? Math.ceil((high - low + 1) / STEPS) : (high - low) / STEPS;
	const steps = whole ? Math.ceil((high - low + 1) / width) : STEPS;
	return Array.from({ length: steps + 1 }, (_, i) => low + width * i);
}

/** The most points of a selection that are asked of, as many as `lance_atlas` reads of one. */
const MOST_ASKED = 65_536;

/** `ids`, or {@link MOST_ASKED} of them spread evenly over all. */
function spreadOver(ids: readonly number[]): readonly number[] {
	if (ids.length <= MOST_ASKED) return ids;
	return Array.from(
		{ length: MOST_ASKED },
		(_, i) => ids[Math.floor((i * ids.length) / MOST_ASKED)]!,
	);
}

/**
 * How a column is spread over the points picked, counted like `like`. Those that each stand for a row and those of a
 * sample, which stand for many, are asked for apart and put together by what they stand for.
 */
export async function readPicked(
	read: ReadDistribution,
	column: string,
	{ stands, rowids }: Pick<Picked, 'stands' | 'rowids'>,
	like: Distribution,
	signal: AbortSignal,
): Promise<Distribution> {
	const parts = new Map<number, number[]>();
	rowids?.forEach((id, i) => {
		const part = parts.get(stands[i]!);
		if (part) part.push(id);
		else parts.set(stands[i]!, [id]);
	});
	const found: [Distribution, number][] = [];
	for (const [each, ids] of parts) {
		const part = await read(column, { rowids: spreadOver(ids), of: ids.length, like }, signal);
		found.push([part, (each * part.rows) / Math.max(1, part.read + part.gone)]);
	}
	if (found.length === 1) return found[0]![0];
	const sum = (of: (d: Distribution, stand: number) => number): number =>
		found.reduce((n, [part, stand]) => n + of(part, stand), 0);
	return {
		...like,
		...extremes(found.flatMap(([part]) => [part.least, part.greatest])),
		counts: like.counts.map((_, i) => sum((d, stand) => d.counts[i]! * stand)),
		others: sum((d, stand) => d.others * stand),
		missing: sum((d) => d.missing),
		read: sum((d) => d.read),
		rows: sum((d) => d.rows),
		gone: sum((d) => d.gone),
		cut: [...new Set(found.flatMap(([part]) => part.cut))],
	};
}

/** Points by their group: each one's code, and how many rows it stands for. */
export interface Coded {
	codes: ArrayLike<number>;
	stands: ArrayLike<number>;
}

/** One group of a category: how many rows of the selection are in it, and its shares of the selection and of all. */
export interface GroupRow {
	code: number;
	selected: number;
	selectedShare: number;
	allShare: number;
}

export interface Groups {
	/** The groups the selection holds the most of, by their share of it. */
	rows: GroupRow[];
	/** The groups it holds too that are not listed: how many, and their shares together. */
	rest: { groups: number; selectedShare: number; allShare: number };
	/** The groups it holds none of. */
	none: { groups: number; allShare: number };
}

/** The rows in each group of `codes`, those of no group (a negative code) as one of their own, and in all. */
function counted({ codes, stands }: Coded): [Map<number, number>, number] {
	const by = new Map<number, number>();
	let rows = 0;
	for (let i = 0; i < codes.length; i++) {
		if (stands[i] === 0) continue;
		const code = Math.max(-1, codes[i]!);
		by.set(code, (by.get(code) ?? 0) + stands[i]!);
		rows += stands[i]!;
	}
	return [by, rows];
}

/** The groups the points `picked` hold, at most `most` of them listed, beside all the points. */
export function groupsOf(points: Coded, picked: Coded, most: number): Groups {
	const [all, rows] = counted(points);
	const [mine, own] = counted(picked);
	const shareOfAll = (code: number): number => (rows > 0 ? (all.get(code) ?? 0) / rows : 0);
	const held = [...mine]
		.map(([code, selected]) => ({
			code,
			selected,
			selectedShare: selected / own,
			allShare: shareOfAll(code),
		}))
		.sort((a, b) => b.selected - a.selected || b.allShare - a.allShare || a.code - b.code);
	// One group past the most is listed as itself: a line for the rest would take as much room and say less.
	const listed = held.length > most + 1 ? held.slice(0, most) : held;
	const rest = held.slice(listed.length);
	const none = [...all.keys()].filter((code) => !mine.has(code));
	const total = (of: number[]): number => of.reduce((n, share) => n + share, 0);
	return {
		rows: listed,
		rest: {
			groups: rest.length,
			selectedShare: total(rest.map((r) => r.selectedShare)),
			allShare: total(rest.map((r) => r.allShare)),
		},
		none: { groups: none.length, allShare: total(none.map(shareOfAll)) },
	};
}

/** One step of a number's range, with the selection's and all the points' shares of their values in it. */
export interface Step {
	from: number;
	to: number;
	selected: number;
	all: number;
	selectedShare: number;
	allShare: number;
}

/** The fewest bars steps are drawn together into. */
const FEWEST = 8;

/** How many of `steps` are drawn as one for a selection whose `n` values were read: a few dozen spread over 32 steps show their gaps
 *  and not their shape. */
const together = (n: number, steps: number): number =>
	Math.min(n >= 256 ? 1 : n >= 64 ? 2 : 4, Math.max(1, Math.floor(steps / FEWEST)));

/** A number's steps over all the points and over the selection, which was counted in the same steps; a selection not
 *  read yet is null and counts nothing. */
export function stepsOf(whole: Distribution, selected: Distribution | null): Step[] {
	const sum = (d: Distribution): number => d.counts.reduce((n, c) => n + c, d.others);
	const [of, mine] = [sum(whole), selected === null ? 0 : sum(selected)];
	const by =
		selected === null ? 1 : together(selected.read - selected.missing, whole.counts.length);
	const made: Step[] = [];
	for (let i = 0; i < whole.counts.length; i += by) {
		const to = Math.min(whole.counts.length, i + by);
		let [own, all] = [0, 0];
		for (let k = i; k < to; k++) {
			own += selected?.counts[k] ?? 0;
			all += whole.counts[k]!;
		}
		made.push({
			from: whole.edges[i]!,
			to: whole.edges[to]!,
			selected: own,
			all,
			selectedShare: mine > 0 ? own / mine : 0,
			allShare: of > 0 ? all / of : 0,
		});
	}
	return made;
}

/** A share in words: whole per cent, and one that is not nothing never said as 0, nor one that is not
 *  all as 100. */
export function percent(share: number): string {
	if (share > 0 && share < 0.01) return '<1 %';
	if (share > 0.99 && share < 1) return '>99 %';
	return `${Math.round(share * 100)} %`;
}

/** What was left out of the numbers drawn, a sentence each; empty where nothing was. */
export function leftOut(whole: Distribution, selected: Distribution | null): string[] {
	const n = (count: number): string => count.toLocaleString();
	const said: string[] = [];
	if (whole.cut.length > 0)
		said.push(`All points: ${n(whole.read)} of ${n(whole.rows)} were counted.`);
	if (selected === null) return said;
	if (selected.cut.length > 0)
		said.push(`Selection: ${n(selected.read)} of ${n(selected.rows)} were counted.`);
	if (selected.missing > 0) said.push(`${n(selected.missing)} selected have no value.`);
	if (selected.others > 0) said.push('Some selected lie outside this range.');
	if (selected.gone > 0) said.push(`${n(selected.gone)} selected are no longer in the table.`);
	return said;
}
