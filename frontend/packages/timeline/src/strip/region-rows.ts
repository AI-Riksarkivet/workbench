/**
 * Stretches of time as rows of the strip (`./strip.ts`): on as many lanes as overlap, and which of them carry their name.
 * Pure; the caller resolves the colours.
 */
import { laneOf, regionsIn, type OrderedRegions, type Region } from './regions.ts';
import type { StripRow, StripSpan } from './strip.ts';
import { xOf, type TimeView } from './view.ts';

/** The regions as rows, one for each of their `lanes`, the first under `label`; one empty row where there are none. `name` is
 *  what they are called where the label does not say. */
export function regionRows(
	regions: readonly Region[],
	row: { id: string; label: string; name?: string; height: number },
	drawn: (region: Region) => StripSpan,
	lanes: ReadonlyMap<number, number> = laneOf(regions),
): StripRow[] {
	const count = Math.max(1, ...[...lanes.values()].map((lane) => lane + 1));
	return Array.from({ length: count }, (_, lane) => ({
		id: `${row.id}:${lane}`,
		label: lane === 0 ? row.label : '',
		name: `${row.name ?? row.label}${lane === 0 ? '' : `, line ${lane + 1}`}`,
		height: row.height,
		edges: true,
		noun: ['region', 'regions'],
		spans: regions.filter((r) => lanes.get(r.index) === lane).map(drawn),
	}));
}

/** The least width a region's class is written on it: narrower, the strip's own block or the region alone says it is
 *  there, and the list beside it names it. */
const NAMED_PX = 12;

/** The regions in `view` wide enough to carry their class, each where it is on a strip `width` pixels wide: found by a
 *  binary search over `ordered`, `moved`, one being dragged, where the drag has it. */
export function namedRegions(
	ordered: OrderedRegions,
	view: TimeView,
	width: number,
	labelOf: (index: number) => string,
	moved: Region | null = null,
): { index: number; label: string; left: number; width: number }[] {
	const out: { index: number; label: string; left: number; width: number }[] = [];
	const inView = regionsIn(ordered, view.start, view.end).filter((r) => r.index !== moved?.index);
	if (moved) inView.push(moved);
	for (const r of inView) {
		if (r.end <= view.start || r.start >= view.end) continue;
		const left = Math.max(0, xOf(view, r.start, width));
		const wide = xOf(view, Math.min(r.end, view.end), width) - left;
		if (wide < NAMED_PX) continue;
		const label = labelOf(r.index);
		if (label) out.push({ index: r.index, label, left, width: wide });
	}
	return out;
}
