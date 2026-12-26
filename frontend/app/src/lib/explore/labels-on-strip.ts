/**
 * The published labels of a recording or a film on the Player's time strip, by the same rows the labeling canvas draws
 * (`@workbench/timeline/region-rows`, `#lib/labels/strip-lanes.ts`): a publish's regions on lanes of their own and its tracks' keyframes on one, named by
 * the publish where two are shown, the second's regions drawn hollow. Read only: no row has ends to take, and none is
 * selected. Pure.
 */
import { rgba } from '@workbench/gpu/css-color';
import { laneOf } from '@workbench/timeline/regions';
import { regionRows } from '@workbench/timeline/region-rows';
import { KEYFRAMES, keyframeTicks, UNCLASSED } from '#lib/labels/strip-lanes.ts';
import type { StripHit, StripRow } from '@workbench/timeline/strip';
import { nearestUnit, type TimeBase } from '@workbench/timeline/time-base';
import type { DrawnLabels } from './drawn-labels.ts';
import type { PointedLabel } from './labels-on-picture.svelte.ts';

const REGION_HEIGHT = 22;
const KEYFRAMES_HEIGHT = 18;

/** The rows of publish `i`, by their ids. */
const regionsRow = (i: number): string => `labels-${i}`;
const keyframesRow = (i: number): string => `labels-${i}-keyframes`;

/** The rows of every publish in `all`, their times in `base`, the strip's own. */
export function labelRows(all: readonly DrawnLabels[], base: TimeBase): StripRow[] {
	const out: StripRow[] = [];
	for (const [i, drawn] of all.entries()) {
		const name = all.length > 1 ? drawn.name : 'Labels';
		const colour = (label: string) => rgba(drawn.colours.get(label) ?? UNCLASSED);
		const own = drawn.base;
		if (own === null) continue;
		const at = (seconds: number): number => nearestUnit(seconds, base);
		if (drawn.tracks.length > 0) {
			const ticks = keyframeTicks(drawn.tracks, (track) => colour(track.label), rgba(UNCLASSED));
			out.push({
				id: keyframesRow(i),
				label: name,
				height: KEYFRAMES_HEIGHT,
				markerNoun: KEYFRAMES,
				spans: [],
				markers: ticks.map((tick) => ({ ...tick, t: at((tick.t * own.num) / own.den) })),
			});
		}
		const { regions } = drawn.regions;
		if (regions.length === 0) continue;
		const label = drawn.tracks.length > 0 ? '' : name;
		out.push(
			...regionRows(
				regions,
				{ id: regionsRow(i), label, name, height: REGION_HEIGHT },
				(region) => ({
					key: String(region.index),
					start: at(region.start),
					end: at(region.end),
					colour: colour(drawn.rows[region.index]?.label ?? ''),
					hollow: drawn.outlined,
				}),
			).map((row) => ({ ...row, edges: false })),
		);
	}
	return out;
}

/** Where each region of `drawn`, publish `i`, is drawn: its row's id. */
export function regionRowOf(drawn: DrawnLabels, i: number): (index: number) => string {
	const lanes = laneOf(drawn.regions.regions);
	return (index) => `${regionsRow(i)}:${lanes.get(index) ?? 0}`;
}

/** The label under the pointer on the strip. */
export function labelUnder(all: readonly DrawnLabels[], hit: StripHit | null): PointedLabel | null {
	if (hit?.area !== 'row') return null;
	for (const [i, drawn] of all.entries()) {
		const table = drawn.publish.table;
		if (hit.row === keyframesRow(i)) {
			const row = drawn.rows.find((r) => r.id === hit.marker?.key);
			return row ? { table, row: row.index } : null;
		}
		if (hit.row.startsWith(`${regionsRow(i)}:`))
			return hit.span ? { table, row: Number(hit.span.key) } : null;
	}
	return null;
}
