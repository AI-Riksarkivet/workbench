<script lang="ts">
	/**
	 * A time line whose marks are drawn and changed: `Timeline`, with a hand on it. The marks are the app's, which hands
	 * their table over again after each thing it is told of here, or does not: a mark let go of is drawn where the table
	 * has it.
	 */
	import { sameRow } from '@workbench/arrow/same-row';
	import { pressed } from '@workbench/keys';
	import type { Table } from 'apache-arrow';
	import type { ComponentProps } from 'svelte';
	import { formatClockTo } from '../clock.ts';
	import type { Mark } from '../marks.ts';
	import type { Region } from '../strip/regions.ts';
	import type { Grip, StripHit } from '../strip/strip.ts';
	import { MICROSECONDS, nearestUnit, secondsOf } from '../time-base.ts';
	import { EDIT_KEYS } from '../timeline-keys.ts';
	import Timeline, { type Hand, type HandAt } from '../Timeline.svelte';
	import { begun, dragged, taken, type Drag, type DragField } from './drag.ts';

	/** Where a mark is: whole units of the base, with no end for a moment. */
	export interface MarkTime {
		start: number;
		end: number | null;
	}

	/** How near an edge snaps, and the least a stretch is drawn, or made by an edge, in pixels of the screen. */
	const SNAP_PX = 8;
	const DRAWN_PX = 4;
	const ENDS_EARLY = 'The mark cannot end here: it starts after the playhead.';

	let {
		marks,
		draw = null,
		lanes = [],
		lane = null,
		snapping = true,
		selected = null,
		ondraw,
		onchange,
		onselect,
		onremove,
		...shown
	}: Omit<ComponentProps<typeof Timeline>, 'hand' | 'marks' | 'onpick' | 'selected'> & {
		/** The marks, a row each. */
		marks: Table;
		/** What a press beside every mark draws: a stretch, dragged; a moment; or nothing, and it seeks. */
		draw?: 'stretch' | 'moment' | null;
		/** The lane a mark drawn goes on; without it the one pressed, or for one drawn on the waveform the first. */
		lane?: string | null;
		/** Whether an edge snaps to the playhead and to the other marks' edges. */
		snapping?: boolean;
		/** The row of the mark selected; `onselect` asks for another, which the app may leave. */
		selected?: number | null;
		/** A mark was drawn: the app's to keep, or not. */
		ondraw: (mark: MarkTime & { lane: string }) => void;
		/** The mark of `row` was moved, or given another start or end. */
		onchange: (row: number, to: MarkTime) => void;
		/** A mark was pressed, or null for a press on a lane beside them all. */
		onselect: (row: number | null) => void;
		/** The selected mark's key to remove it was pressed; without this there is none. */
		onremove?: (row: number) => void;
	} = $props();

	let line = $state<ReturnType<typeof Timeline> | null>(null);
	export const seek = (unit: number): void => line?.seek(unit);
	export const play = (): void => line?.play();
	export const pause = (): void => line?.pause();
	export const zoomBy = (factor: number): void => line?.zoomBy(factor);
	export const showWhole = (): void => line?.showWhole();
	export const show = (row: number): void => line?.show(row);

	/** Which recording it is: what the hand holds and what the keys began are of one, and let go of with it. */
	const src = $derived(shown.src);
	const playback = $derived(shown.playback);
	const recording = $derived(playback?.recording);
	/** What the hand holds: the drag, the lane it is on, and the table it began on, which is the one drawn until it is let
	 *  go of. */
	let held = $derived.by<{ drag: Drag; lane: string; table: Table; moved: boolean } | null>(
		() => (void [src, playback, recording], null),
	);
	/** Where a stretch being marked from the keyboard starts, in units. */
	let begunAt = $derived.by<number | null>(() => (void [src, playback, recording], null));
	/** Why the key pressed last changed nothing, until the next key or press. */
	let refusal = $derived.by<string | null>(() => (void [src, playback, recording, selected], null));
	const base = $derived(playback?.base() ?? shown.base ?? MICROSECONDS);

	const field = (at: HandAt): DragField => ({
		regions: at.marks.map(({ row, start, end }): Region => ({
			index: row,
			start: secondsOf(start, at.base),
			end: secondsOf(end ?? start, at.base),
		})),
		playhead: at.playhead,
		tolerance: snapping ? at.secondsIn(SNAP_PX) : 0,
		duration: at.duration,
		unit: at.base.num / at.base.den,
		least: at.secondsIn(DRAWN_PX),
	});
	/** The lane of a mark drawn beside every lane. */
	const laneOfNew = (at: HandAt): string => lane ?? lanes[0] ?? at.marks[0]?.lane ?? '';

	/** Where the drag has its mark. */
	const timeOf = (drag: Drag): MarkTime => {
		const unit = (seconds: number): number => nearestUnit(seconds, base);
		return drag.mode === 'moment'
			? { start: unit(drag.at), end: null }
			: { start: unit(drag.start), end: unit(drag.end) };
	};

	function down(hit: StripHit, e: PointerEvent, at: HandAt): boolean {
		refusal = null;
		const row = at.markAt(hit);
		if (row !== null) {
			onselect(row);
			// The app may keep the one it has.
			const mark = at.marks.find((one) => one.row === row);
			if (selected !== row || !mark) return true;
			const drag: Drag =
				mark.end === null
					? { mode: 'moment', index: row, at: secondsOf(mark.start, at.base) }
					: taken(
							{
								index: row,
								start: secondsOf(mark.start, at.base),
								end: secondsOf(mark.end, at.base),
							},
							hit.t,
							hit.area === 'row' ? hit.edge : null,
							field(at),
						);
			held = { drag, lane: mark.lane, table: marks, moved: false };
			return true;
		}
		if (hit.area === 'row') onselect(null);
		const onLane = at.laneOf(hit);
		if (draw === null || e.shiftKey || (hit.area !== 'wave' && onLane === null)) return false;
		const drag: Drag =
			draw === 'moment' ? { mode: 'moment', index: -1, at: hit.t } : begun(hit.t, field(at));
		held = { drag, lane: lane ?? onLane ?? laneOfNew(at), table: marks, moved: false };
		return true;
	}

	function letGo(at: HandAt): void {
		if (held === null) return;
		const { drag, lane, table, moved } = held;
		held = null;
		const to = timeOf(drag);
		if (drag.mode === 'create') {
			// A press with no drag is a click, by what it is on the screen: it seeks.
			if (drag.end - drag.start < at.secondsIn(DRAWN_PX) || to.end === to.start) at.goTo(drag.from);
			else ondraw({ ...to, lane });
		} else if (drag.index < 0) ondraw({ ...to, lane });
		else if (!moved) {
			if (drag.mode === 'moment') at.goTo(drag.at);
		}
		// The row held may be another's by now, or no one's, in a table that came meanwhile.
		else if (table === marks || sameRow(table, marks, drag.index)) onchange(drag.index, to);
	}

	const hand: Hand = {
		grip(hit, at) {
			const row = at.markAt(hit);
			if (row === null) return null;
			if (row !== selected) return 'pointer';
			return hit.area === 'row' && hit.edge ? 'ew-resize' : 'grab';
		},
		drawn(all) {
			if (held === null) return all;
			const { drag, lane } = held;
			const to = timeOf(drag);
			if (drag.mode === 'create' || drag.index < 0)
				return [...all, { row: -1, ...to, label: '', lane } satisfies Mark];
			return all.map((mark) => (mark.row === drag.index ? { ...mark, ...to } : mark));
		},
		onpointer(kind, hit, e, at) {
			if (kind === 'down') return down(hit, e, at);
			if (held === null) return false;
			if (kind === 'move')
				held = { ...held, drag: dragged(held.drag, hit.t, field(at)), moved: true };
			else if (e.type === 'pointercancel') held = null;
			else letGo(at);
			return true;
		},
		onkey(e, at) {
			refusal = null;
			if (pressed(e, EDIT_KEYS.letGo)) {
				if (held !== null) held = null;
				else if (begunAt !== null) begunAt = null;
				else if (selected !== null) onselect(null);
				else return false;
				return true;
			}
			// Nothing else is done to what the pointer holds.
			if (held !== null) return Object.values(EDIT_KEYS).some((key) => pressed(e, key));
			const mark = at.marks.find(({ row }) => row === selected);
			const unit = at.unitOf(at.playhead);
			if (pressed(e, EDIT_KEYS.start)) {
				if (mark) {
					if (mark.end === null || unit < mark.end)
						onchange(mark.row, { start: unit, end: mark.end });
					else refusal = 'The mark cannot start here: it ends before the playhead.';
				} else if (draw === 'moment') ondraw({ start: unit, end: null, lane: laneOfNew(at) });
				else if (draw === 'stretch') begunAt = unit;
				else return false;
				return true;
			}
			if (pressed(e, EDIT_KEYS.end)) {
				if (begunAt !== null) {
					if (unit <= begunAt) {
						refusal = ENDS_EARLY;
						return true;
					}
					const start = begunAt;
					begunAt = null;
					ondraw({ start, end: unit, lane: laneOfNew(at) });
				} else if (mark && mark.end !== null) {
					if (unit > mark.start) onchange(mark.row, { start: mark.start, end: unit });
					else refusal = ENDS_EARLY;
				} else return false;
				return true;
			}
			if (mark && onremove && pressed(e, EDIT_KEYS.remove)) {
				onremove(mark.row);
				return true;
			}
			return false;
		},
	};
</script>

<Timeline bind:this={line} {...shown} {lanes} marks={held?.table ?? marks} {selected} {hand} />
{#if refusal !== null}
	<p class="text-muted-foreground px-3 text-xs" role="status">{refusal}</p>
{:else if begunAt !== null}
	<p class="text-muted-foreground px-3 text-xs" role="status">
		A mark starts at {formatClockTo(secondsOf(begunAt, base), 2)}. ] ends it at the playhead, and
		Esc lets go of it.
	</p>
{/if}
