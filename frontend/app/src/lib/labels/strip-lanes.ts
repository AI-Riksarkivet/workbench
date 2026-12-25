/**
 * An item's timed labels as rows of the time strip (`#lib/media/time/strip.ts`): its regions of time on as many lanes as
 * overlap, and a film's tracks as one row of their keyframes, or of one track's life. Pure; the caller resolves the
 * colours.
 */
import type { Rgba, StripMarker, StripRow, StripSpan } from '#lib/media/time/strip.ts';
import { xOf, type TimeView } from '#lib/media/time/view.ts';
import { laneOf, regionsIn, type OrderedRegions, type Region } from './regions.ts';
import { presence, type Track } from './tracks.ts';

/** The colour of a label whose class has none, and of the moment a track leaves the picture. */
export const UNCLASSED = '#64748b';

/** The regions as rows, one for each of their `lanes`, the first under `label`; one empty row where there are none. */
export function regionRows(
	regions: readonly Region[],
	row: { id: string; label: string; height: number },
	drawn: (region: Region) => StripSpan,
	lanes: ReadonlyMap<number, number> = laneOf(regions),
): StripRow[] {
	const count = Math.max(1, ...[...lanes.values()].map((lane) => lane + 1));
	return Array.from({ length: count }, (_, lane) => ({
		id: `${row.id}:${lane}`,
		label: lane === 0 ? row.label : '',
		height: row.height,
		edges: true,
		noun: ['region', 'regions'],
		spans: regions.filter((r) => lanes.get(r.index) === lane).map(drawn),
	}));
}

/** A track's life as spans, up to unit `end`, each `pick`ed as the caller says. */
export const lifeOf = (track: Track, end: number, colour: Rgba, pick?: number): StripSpan[] =>
	presence(track, end).map((p, i) => ({
		key: `${track.group}:${i}`,
		start: p.start,
		end: p.end,
		colour,
		...(pick === undefined ? {} : { pick }),
	}));

/** Every track's keyframes as ticks, each in its track's colour, one that leaves the picture in `gone`. */
export const keyframeTicks = (
	tracks: readonly Track[],
	colourOf: (track: Track) => Rgba,
	gone: Rgba,
): StripMarker[] =>
	tracks.flatMap((track) => {
		const colour = colourOf(track);
		return track.keyframes.map((k) => ({
			key: k.id,
			t: k.t,
			colour: k.outside ? gone : colour,
			tick: true,
		}));
	});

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
