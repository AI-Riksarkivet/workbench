/** The keys of the ready-made time lines, as the tables their handlers ask: the time line's own, which the strip's zoom
 *  keys (`STRIP_KEYS`) are taken beside, and those of one whose marks are changed. A page's sheet of shortcuts lists
 *  them. */
import type { Shortcut } from '@workbench/keys';

export const TIMELINE_KEYS = {
	play: { press: ['Space'], does: 'Play or pause' },
	second: { press: ['Shift+ArrowLeft', 'Shift+ArrowRight'], does: 'Move the playhead a second' },
	step: {
		press: ['ArrowLeft', 'ArrowRight'],
		does: 'Move the playhead a tenth of a second, or a video’s a frame',
	},
	next: { press: ['N'], does: 'Next mark' },
	previous: { press: ['P'], does: 'Previous mark' },
	mute: { press: ['M'], does: 'Mute, or let it sound' },
} as const satisfies Record<string, Shortcut>;

export const EDIT_KEYS = {
	start: {
		press: ['['],
		does: 'Start the selected mark at the playhead, or a new one where none is selected',
	},
	end: { press: [']'], does: 'End it at the playhead' },
	letGo: {
		press: ['Escape'],
		does: 'Let go of what is being drawn or moved, else of the selected mark',
	},
	remove: { press: ['Delete', 'Backspace'], does: 'Remove the selected mark' },
} as const satisfies Record<string, Shortcut>;
