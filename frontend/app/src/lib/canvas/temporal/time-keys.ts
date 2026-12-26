/**
 * The keys of an item that has time (a recording, a video), with what each does there: the table the handler acts on
 * (`TemporalCanvas.svelte`), the sheet of shortcuts lists, and the tool rail leaves its letters to, since on such an item
 * a key means one thing. The arrows, Space and + − 0 are the time's wherever the focus is on the item, and so is the
 * wheel over the time line; the picture of a video zooms and pans with its own buttons, the wheel over it and the Pan
 * tool.
 */
import { STRIP_WHEEL } from '@workbench/timeline/keys';
import type { Shortcut } from '@workbench/keys';
import type { ShortcutGroup } from '#lib/shell/shortcuts.svelte.ts';

/** What can be done with regions of time on an item: `edit` where one can be marked, or one it has be moved; `read` where
 *  it has some to go to and play; `none` where it has none and none can be marked, as on a project of boxes alone. */
export type RegionKeys = 'none' | 'read' | 'edit';

/** An item with time as its keys see it: its kind, what can be done with its regions, and whether it takes an edit of
 *  time now. */
export interface TimedItem {
	readonly kind: 'audio' | 'video';
	readonly regions: RegionKeys;
	readonly edits: boolean;
}

/** A key of the time canvas: `onVideo` says what it does on a video where that differs, `only` that it is one kind's
 *  alone, `edits` that it edits a track, `region` that it is about a region of time, and what it asks to do with one. */
export interface TimeKey extends Shortcut {
	readonly onVideo?: string;
	readonly only?: TimedItem['kind'];
	readonly edits?: true;
	readonly region?: 'read' | 'edit';
}

export const TIME_KEYS = {
	playRegion: { press: ['Shift+Space'], does: 'Play the selected region', region: 'read' },
	play: { press: ['Space'], does: 'Play or pause' },
	second: { press: ['Shift+ArrowLeft', 'Shift+ArrowRight'], does: 'Move the playhead a second' },
	fine: {
		press: ['Alt+ArrowLeft', 'Alt+ArrowRight'],
		does: 'Move the playhead 10 ms',
		only: 'audio',
	},
	step: {
		press: ['ArrowLeft', 'ArrowRight'],
		does: 'Move the playhead 100 ms',
		onVideo: 'Step a frame back or on',
	},
	start: {
		press: ['['],
		does: 'Start the selected region at the playhead, or a new one where none is selected',
		region: 'edit',
	},
	end: { press: [']'], does: 'End it at the playhead', region: 'edit' },
	letGo: {
		press: ['Escape'],
		does: 'Give up what is being dragged, or a start marked with [',
		region: 'edit',
	},
	nudgeStart: {
		press: [',', '.'],
		does: 'Move the selected region’s start 10 ms; Alt 100 ms',
		onVideo: 'Move the selected region’s start a frame; Alt 100 ms',
		region: 'edit',
	},
	nudgeEnd: {
		press: ['<', '>'],
		does: 'Move the selected region’s end 10 ms; Alt 100 ms',
		onVideo: 'Move the selected region’s end a frame; Alt 100 ms',
		region: 'edit',
	},
	next: { press: ['N'], does: 'Next region', region: 'read' },
	previous: { press: ['P'], does: 'Previous region', region: 'read' },
	loop: { press: ['L'], does: 'Loop the selected region', region: 'read' },
	snap: { press: ['S'], does: 'Snap edges to the playhead and to each other', region: 'edit' },
	mute: { press: ['M'], does: 'Mute, or let it sound' },
	copy: {
		press: ['T'],
		does: 'Copy the selected track’s box to the next frame, as a keyframe',
		only: 'video',
		edits: true,
	},
	outside: {
		press: ['O'],
		does: 'Mark the selected track outside the picture here, or back in',
		only: 'video',
		edits: true,
	},
	zoomIn: { press: ['+', '='], does: 'Zoom in on the time line' },
	zoomOut: { press: ['-'], does: 'Zoom out of the time line' },
	whole: { press: ['0'], does: 'Show the whole recording' },
} as const satisfies Record<string, TimeKey>;

/** Whether `key` does anything on `item`: what the sheet lists and the handler answers. */
export const offersKey = (key: TimeKey, { kind, regions, edits }: TimedItem): boolean =>
	(!key.only || key.only === kind) &&
	(!key.edits || edits) &&
	(!key.region || regions === 'edit' || regions === key.region);

/** The time canvas's keys on `item`, as the sheet lists them. */
export function timeShortcuts(item: TimedItem): ShortcutGroup {
	const { kind } = item;
	return {
		heading: kind === 'video' ? 'The video' : 'The recording',
		note: `The arrows, Space and + − 0 move in time wherever the focus is on the item. ${STRIP_WHEEL}${
			kind === 'video'
				? ' Where the lanes under the waveform do not all fit, the wheel over them scrolls them, and with Shift time. The picture zooms and pans with its own buttons, the wheel over it and the Pan tool.'
				: ''
		}`,
		items: Object.values<TimeKey>(TIME_KEYS)
			.filter((key) => offersKey(key, item))
			.map(({ press, does, onVideo }) => ({
				press,
				does: kind === 'video' ? (onVideo ?? does) : does,
			})),
	};
}

/** The letters the time canvas takes, which no tool's key may also claim on an item with time. */
export const TIME_LETTERS: ReadonlySet<string> = new Set(
	Object.values<TimeKey>(TIME_KEYS)
		.flatMap((key) => key.press)
		.filter((press) => /^[A-Z]$/.test(press))
		.map((press) => press.toLowerCase()),
);
