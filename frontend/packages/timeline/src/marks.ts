/**
 * An app's marks on a time line: an Arrow table, a row a mark, read into the rows the strip draws (`./strip/strip.ts`).
 * A mark is a stretch from `time_start` to `time_end`, or, with no end, a moment. Pure.
 */
import type { Rows } from '@workbench/arrow/rows';
import { inOrder, laneOf, type Region } from './strip/regions.ts';
import { regionRows } from './strip/region-rows.ts';
import type { Rgba, StripHit, StripRow } from './strip/strip.ts';
import { secondsOf, type TimeBase } from './time-base.ts';

/** One mark, its times whole units of the time line's base. */
export interface Mark {
	/** Its row in the table. */
	row: number;
	start: number;
	/** Null for a moment. */
	end: number | null;
	/** Its class, or what it says: what is written on it and gives it its colour. */
	label: string;
	/** The lane it is on, by its name. */
	lane: string;
}

/** The marks of `rows`: a row with no start is none, and a table with no column of them is not one of marks. */
export function marksOf(rows: Rows): Mark[] | null {
	if (!rows.has('time_start')) return null;
	const [starts, ends] = [rows.numbers('time_start'), rows.numbers('time_end')];
	const [labels, lanes] = [rows.texts('label'), rows.texts('lane')];
	const out: Mark[] = [];
	starts.forEach((start, row) => {
		if (!Number.isFinite(start)) return;
		const end = ends[row] ?? Number.NaN;
		out.push({
			row,
			start,
			end: Number.isFinite(end) ? end : null,
			label: labels[row] ?? '',
			lane: lanes[row] ?? '',
		});
	});
	return out;
}

/** A mark with no colour of its own. */
const PLAIN = '#64748b';
/** A lane's height, and that of each line under it where its stretches overlap. */
const LANE_HEIGHT = 24;

/** The marks as the strip draws them, with what finds one again. */
export interface MarkRows {
	rows: StripRow[];
	/** The stretches of each lane in time order, for what is written on them, and the strip row each is on. */
	named: { regions: ReturnType<typeof inOrder>; rowOf: (row: number) => string }[];
	/** The strip row the mark of `row` is on. */
	rowOf: (row: number) => string;
	/** The row of the table under a place on the strip, or null. */
	markAt: (hit: StripHit) => number | null;
	/** The name of the lane a row of the strip is. */
	laneOf: (stripRow: string) => string | null;
}

/** `marks` on a lane for each of their names: `lanes` in their order, whether they hold any or not, then the others in the
 *  order first met. `edges` draws each stretch's ends, which can be taken. */
export function markRows(
	marks: readonly Mark[],
	base: TimeBase,
	colourOf: (css: string) => Rgba,
	colours: ReadonlyMap<string, string>,
	{ edges = false, lanes = [] }: { edges?: boolean; lanes?: readonly string[] } = {},
): MarkRows {
	const byLane = new Map<string, Mark[]>(lanes.map((lane) => [lane, []]));
	for (const mark of marks) {
		const held = byLane.get(mark.lane);
		if (held) held.push(mark);
		else byLane.set(mark.lane, [mark]);
	}
	const colour = (label: string): Rgba => colourOf(colours.get(label) ?? colours.get('') ?? PLAIN);
	const rows: StripRow[] = [];
	const named: MarkRows['named'] = [];
	const names = [...byLane.keys()];
	[...byLane.values()].forEach((held, n) => {
		const labels = new Map(held.map((mark) => [mark.row, mark]));
		const regions: Region[] = held.flatMap(({ row, start, end }) =>
			end === null
				? []
				: [{ index: row, start: secondsOf(start, base), end: secondsOf(end, base) }],
		);
		const lines = laneOf(regions);
		const drawn = regionRows(
			regions,
			{ id: `lane-${n}`, label: names[n] ?? '', name: names[n] || 'Marks', height: LANE_HEIGHT },
			({ index }) => {
				const mark = labels.get(index);
				return {
					key: String(index),
					start: mark?.start ?? 0,
					end: mark?.end ?? 0,
					colour: colour(mark?.label ?? ''),
					label: mark?.label ?? '',
					pick: index,
				};
			},
			lines,
		).map((row): StripRow => ({ ...row, edges, noun: ['mark', 'marks'] }));
		const moments = held.filter(({ end }) => end === null);
		if (drawn[0] && moments.length > 0)
			drawn[0] = {
				...drawn[0],
				markers: moments.map(({ row, start, label }) => ({
					key: String(row),
					t: start,
					colour: colour(label),
					pick: row,
				})),
			};
		rows.push(...drawn);
		named.push({
			regions: inOrder(regions),
			rowOf: (row) => `lane-${n}:${lines.get(row) ?? 0}`,
		});
	});
	return {
		rows,
		named,
		rowOf: (row) => {
			const mark = marks.find((one) => one.row === row);
			return named[names.indexOf(mark?.lane ?? '')]?.rowOf(row) ?? '';
		},
		markAt: (hit) => {
			if (hit.area !== 'row') return null;
			const key = hit.marker?.key ?? hit.span?.key;
			return key === undefined ? null : Number(key);
		},
		laneOf: (stripRow) => names[Number(/^lane-(\d+):/.exec(stripRow)?.[1] ?? -1)] ?? null,
	};
}

/** The mark after (`1`) or before (`-1`) the one of `row` in time; from the playhead's `unit` where that is none. */
export function markBeside(
	marks: readonly Mark[],
	row: number | null,
	way: 1 | -1,
	unit: number,
): Mark | null {
	const sorted = [...marks].sort((a, b) => a.start - b.start || a.row - b.row);
	const at = sorted.findIndex((mark) => mark.row === row);
	if (at >= 0) return sorted[at + way] ?? null;
	return (
		(way === 1
			? sorted.find(({ start }) => start > unit)
			: sorted.findLast(({ start }) => start < unit)) ?? null
	);
}
