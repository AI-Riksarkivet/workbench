/**
 * The Label grid's keys, as one table: the grid's handler asks it which key was pressed, the grid's own Help and the
 * description a screen reader is given list it, and so does the sheet of shortcuts (`#lib/shell/shortcuts.svelte.ts`).
 */
import type { Shortcut } from '#lib/shell/shortcuts.svelte.ts';

export const GRID_KEYS = {
	label: { press: ['Digit'], does: 'Label it, and go to the next' },
	add: { press: ['Alt+Digit'], does: 'Add a label beside the others' },
	choose: { press: ['C'], does: 'Choose a label from the list, and go to the next' },
	clear: { press: ['Delete', 'Backspace'], does: 'Clear its labels' },
	along: {
		press: ['Shift+ArrowLeft', 'Shift+ArrowUp', 'Shift+ArrowRight', 'Shift+ArrowDown'],
		does: 'Select along the way',
	},
	move: { press: ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'], does: 'Move' },
	pick: { press: ['Space'], does: 'Select one more, or let it go' },
	page: { press: ['Mod+A'], does: 'Select the whole page' },
	none: { press: ['Escape'], does: 'Select nothing' },
	keep: { press: ['Alt+A'], does: 'Keep a model’s proposals' },
	remove: { press: ['Alt+R'], does: 'Remove them' },
	redo: { press: ['Mod+Shift+Z', 'Mod+Y'], does: 'Redo' },
	undo: { press: ['Mod+Z'], does: 'Undo' },
	similar: { press: ['F'], does: 'Find the items most like it' },
	text: { press: ['F2'], does: 'Edit its text in place' },
	open: { press: ['Enter'], does: 'Open it on the canvas' },
} as const satisfies Record<string, Shortcut>;
