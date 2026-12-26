/**
 * What a press on a time strip that marks or moves a stretch makes of it, as the pointer goes: a new stretch, an edge
 * or the whole of one moved, or a moment. Every edge snaps to the playhead and to the other stretches' edges. Pure: its
 * holder says what is pressed, draws what is held and keeps what is let go. Times are seconds, as the strip's own pointer
 * is; whole units are made of them when a drag ends.
 */
import { clampTo } from '../clock.ts';
import { snapTargets, snapTo, type Region } from '../strip/regions.ts';

export type Drag =
	| { mode: 'create'; from: number; start: number; end: number }
	| {
			mode: 'start' | 'end' | 'move';
			index: number;
			offset: number;
			start: number;
			end: number;
			/** The shortest an edge makes it: `DragField.least`, or its own length where it was shorter. */
			least: number;
	  }
	| { mode: 'moment'; index: number; at: number };

/** What a drag goes by. */
export interface DragField {
	/** The stretches there are, whose edges the ones moved snap to. */
	regions: readonly Region[];
	playhead: number;
	/** How near an edge snaps, in seconds; 0 snaps none. */
	tolerance: number;
	/** The recording's length, 0 while it is not known. */
	duration: number;
	/** The shortest stretch there is: one unit, in seconds. */
	unit: number;
	/** The shortest an edge dragged to the other leaves, in seconds: what can be seen, and taken again. */
	least: number;
}

/** `mark` with its `edge` put at `unit`, or, where that leaves it no length, why it is not, of a `noun`. */
export function edgeAt<End extends number | null>(
	mark: { start: number; end: End },
	edge: 'start' | 'end',
	unit: number,
	noun = 'mark',
): { start: number; end: End | number } | string {
	if (edge === 'end')
		return unit > mark.start
			? { start: mark.start, end: unit }
			: `The ${noun} cannot end here: it starts after the playhead.`;
	return mark.end === null || unit < mark.end
		? { start: unit, end: mark.end }
		: `The ${noun} cannot start here: it ends before the playhead.`;
}

const snapped = (t: number, moving: number | null, field: DragField): number =>
	field.tolerance > 0
		? snapTo(t, snapTargets(field.regions, moving, field.playhead), field.tolerance)
		: t;

/** A new stretch begun at `t`. */
export function begun(t: number, field: DragField): Drag {
	const from = snapped(clampTo(t, field.duration), null, field);
	return { mode: 'create', from, start: from, end: from };
}

/** `region` taken at `t`: by its `edge`, or by its body. */
export const taken = (
	region: Region,
	t: number,
	edge: 'start' | 'end' | null,
	field: DragField,
): Drag => ({
	mode: edge ?? 'move',
	index: region.index,
	offset: clampTo(t, field.duration) - region.start,
	start: region.start,
	end: region.end,
	least: Math.max(field.unit, Math.min(field.least, region.end - region.start)),
});

/** `drag` with the pointer at `moment`. */
export function dragged(drag: Drag, moment: number, field: DragField): Drag {
	const t = clampTo(moment, field.duration);
	switch (drag.mode) {
		case 'create': {
			const at = snapped(t, null, field);
			return { ...drag, start: Math.min(drag.from, at), end: Math.max(drag.from, at) };
		}
		case 'start':
			return {
				...drag,
				start: Math.min(snapped(t, drag.index, field), drag.end - drag.least),
			};
		case 'end':
			return {
				...drag,
				end: Math.max(snapped(t, drag.index, field), drag.start + drag.least),
			};
		case 'move': {
			const length = drag.end - drag.start;
			let start = clampTo(t - drag.offset, field.duration);
			const at = snapped(start, drag.index, field);
			const end = snapped(start + length, drag.index, field);
			if (at !== start) start = at;
			else if (end !== start + length) start = end - length;
			start = Math.min(Math.max(0, start), Math.max(0, field.duration - length));
			return { ...drag, start, end: start + length };
		}
		case 'moment':
			return { ...drag, at: t };
	}
}
