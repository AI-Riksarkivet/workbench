/**
 * The labeling canvas's keys, as one table: `CanvasShell.svelte`'s handler, the side panel's and the walk's ask it which
 * key was pressed, and the sheet of shortcuts lists it (`#lib/shell/shortcuts.svelte.ts`). The tools' keys are the tools'
 * own (`tool-defs.ts`), and those of an item with time `temporal/time-keys.ts`'s.
 */
import type { Shortcut } from '@workbench/keys';
import type { ShortcutGroup } from '#lib/shell/shortcuts.svelte.ts';
import { hasPicture, offeredTools } from './tool-defs.ts';
import { TIME_LETTERS, timeShortcuts, type RegionKeys } from './temporal/time-keys.ts';

/** The picture under the cursor, while the canvas has the focus. */
export const CURSOR_KEYS = {
	move: {
		press: ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'],
		does: 'Move the cursor, or with Pan the view; Shift ten steps',
	},
	press: {
		press: ['Space'],
		does: 'Press at the cursor: a click, or a stroke’s start and its end',
	},
	zoomIn: { press: ['+', '='], does: 'Zoom in' },
	zoomOut: { press: ['-'], does: 'Zoom out' },
	fit: { press: ['0'], does: 'Fit the picture' },
} as const satisfies Record<string, Shortcut>;

/** While a drawing tool is held. */
export const STROKE_KEYS = {
	finish: { press: ['Enter'], does: 'Finish a polygon' },
	cancel: { press: ['Escape'], does: 'Cancel what is being drawn' },
	back: { press: ['Backspace'], does: 'Undo a polygon’s last vertex' },
} as const satisfies Record<string, Shortcut>;

/** The annotation selected, and the list of them. */
export const ANNOTATION_KEYS = {
	classes: {
		press: ['Digit'],
		does: 'Give the selected region a class, or the next one drawn where none is selected',
	},
	picker: { press: ['C'], does: 'Choose its class from the list' },
	keep: { press: ['A', 'Enter'], does: 'Accept it, and go to the next' },
	reject: { press: ['R'], does: 'Reject it, and go to the next' },
	next: { press: ['J', 'ArrowDown'], does: 'Next annotation' },
	previous: { press: ['K', 'ArrowUp'], does: 'Previous annotation' },
	polygon: { press: ['P'], does: 'Turn it into a polygon' },
	remove: { press: ['Delete', 'Backspace'], does: 'Delete it' },
	letGo: { press: ['Escape'], does: 'Select nothing' },
	keepAll: { press: ['Alt+A'], does: 'Keep every proposal of the item' },
	removeAll: { press: ['Alt+R'], does: 'Remove every proposal of the item' },
} as const satisfies Record<string, Shortcut>;

/** Text on the item: lines, and the spans marked in them. */
export const TEXT_KEYS = {
	mark: { press: ['Enter'], does: 'Mark the selected text as a span, and pick its class' },
	spanEnd: { press: ['Alt+ArrowLeft', 'Alt+ArrowRight'], does: 'Move the selected span’s end' },
	spanStart: {
		press: ['Alt+Shift+ArrowLeft', 'Alt+Shift+ArrowRight'],
		does: 'Move the selected span’s start',
	},
} as const satisfies Record<string, Shortcut>;

/** The work as a whole. */
export const WORK_KEYS = {
	save: { press: ['Mod+S'], does: 'Save' },
	redo: { press: ['Mod+Shift+Z', 'Mod+Y'], does: 'Redo' },
	undo: { press: ['Mod+Z'], does: 'Undo' },
} as const satisfies Record<string, Shortcut>;

/** A reviewer's verdict on the whole item, by the event it fires. */
export const REVIEW_KEYS = {
	accept: { press: ['Shift+A'], does: 'Accept the item' },
	fix_and_accept: { press: ['Shift+F'], does: 'Accept it with your fixes' },
	request_changes: { press: ['Shift+R'], does: 'Send it back with a note' },
} as const satisfies Record<string, Shortcut>;

/** The walk the item is on: the labeling queue, or a pass. */
export const WALK_KEYS = {
	next: { press: ['PageDown'], does: 'Next item' },
	previous: { press: ['PageUp'], does: 'Previous item' },
} as const satisfies Record<string, Shortcut>;

/** The canvas's keys on an item of `kind`, as the sheet lists them: what does nothing there is left out. */
export function canvasShortcuts(canvas: {
	kind: 'image' | 'audio' | 'video' | 'text' | null;
	/** Whether the item shows lines of text. */
	text: boolean;
	/** What can be done with regions of time on it, and whether it takes an edit of time now. */
	regions: RegionKeys;
	edits: boolean;
	reviewing: boolean;
	tools: Parameters<typeof offeredTools>[0];
}): ShortcutGroup[] {
	const { kind } = canvas;
	const timed = kind === 'audio' || kind === 'video';
	const tools: Shortcut[] = hasPicture(kind)
		? offeredTools(canvas.tools)
				.filter((tool) => !(timed && TIME_LETTERS.has(tool.key.toLowerCase())))
				.map((tool) => ({ press: [tool.key], does: tool.label }))
		: [];
	const { polygon, ...annotation } = ANNOTATION_KEYS;
	return [
		...(timed ? [timeShortcuts({ kind, regions: canvas.regions, edits: canvas.edits })] : []),
		{ heading: 'Tools', items: tools },
		{
			heading: 'Drawing',
			items: [
				...(timed || kind === 'text' ? [] : Object.values(CURSOR_KEYS)),
				...(hasPicture(kind) ? Object.values(STROKE_KEYS) : []),
			],
		},
		...(canvas.text ? [{ heading: 'Text', items: Object.values(TEXT_KEYS) }] : []),
		{
			heading: 'Annotations',
			items: [...Object.values(annotation), ...(kind === 'image' ? [polygon] : [])],
		},
		{ heading: 'The work', items: Object.values(WORK_KEYS) },
		...(canvas.reviewing ? [{ heading: 'Reviewing', items: Object.values(REVIEW_KEYS) }] : []),
		{ heading: 'The queue', items: Object.values(WALK_KEYS) },
	];
}
