/**
 * The keys of an item that has time (a recording, a video), with what each does there: the table the handler acts on
 * (`TemporalCanvas.svelte`), the sheet of shortcuts lists, and the tool rail leaves its letters to, since on such an item
 * a key means one thing. The arrows, Space and + − 0 are the time's wherever the focus is on the item; the picture of a
 * video zooms and pans with its own buttons, the wheel and the Pan tool.
 */
import type { Shortcut, ShortcutGroup } from '#lib/shell/shortcuts.svelte.ts';

/** A key of the time canvas: `onVideo` says what it does on a video where that differs, `video` that it is one's alone. */
export interface TimeKey extends Shortcut {
	readonly onVideo?: string;
	readonly video?: true;
}

export const TIME_KEYS = {
	playRegion: { press: ['Shift+Space'], does: 'Play the selected region' },
	play: { press: ['Space'], does: 'Play or pause' },
	second: { press: ['Shift+ArrowLeft', 'Shift+ArrowRight'], does: 'Move the playhead a second' },
	fine: { press: ['Alt+ArrowLeft', 'Alt+ArrowRight'], does: 'Move the playhead 10 ms' },
	step: {
		press: ['ArrowLeft', 'ArrowRight'],
		does: 'Move the playhead 100 ms',
		onVideo: 'Step a frame back or on',
	},
	start: {
		press: ['['],
		does: 'Start the selected region at the playhead, or a new one where none is selected',
	},
	end: { press: [']'], does: 'End it at the playhead' },
	nudgeStart: {
		press: [',', '.'],
		does: 'Move the selected region’s start 10 ms; Alt 100 ms',
		onVideo: 'Move the selected region’s start a frame; Alt 100 ms',
	},
	nudgeEnd: {
		press: ['<', '>'],
		does: 'Move the selected region’s end 10 ms; Alt 100 ms',
		onVideo: 'Move the selected region’s end a frame; Alt 100 ms',
	},
	next: { press: ['N'], does: 'Next region' },
	previous: { press: ['P'], does: 'Previous region' },
	loop: { press: ['L'], does: 'Loop the selected region' },
	snap: { press: ['S'], does: 'Snap edges to the playhead and to each other' },
	mute: { press: ['M'], does: 'Mute, or let it sound' },
	copy: {
		press: ['T'],
		does: 'Copy the selected track’s box to the next frame, as a keyframe',
		video: true,
	},
	outside: {
		press: ['O'],
		does: 'Mark the selected track outside the picture here, or back in',
		video: true,
	},
	zoomIn: { press: ['+', '='], does: 'Zoom in on the time line' },
	zoomOut: { press: ['-'], does: 'Zoom out of the time line' },
	whole: { press: ['0'], does: 'Show the whole recording' },
} as const satisfies Record<string, TimeKey>;

/** The time canvas's keys on an item of `kind`, as the sheet lists them. */
export function timeShortcuts(kind: 'audio' | 'video'): ShortcutGroup {
	return {
		heading: kind === 'video' ? 'The video' : 'The recording',
		note: `The arrows, Space and + − 0 move in time wherever the focus is on the item.${
			kind === 'video'
				? ' The picture zooms and pans with its own buttons, the wheel and the Pan tool.'
				: ''
		}`,
		items: Object.values<TimeKey>(TIME_KEYS)
			.filter((key) => kind === 'video' || key.video !== true)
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
