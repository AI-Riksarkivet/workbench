/**
 * The keys of the time strip, as the table its handler asks and the sheet of shortcuts lists
 * (`#lib/shell/shortcuts.svelte.ts`). The image stage's are its package's (`STAGE_KEYS`, `@workbench/image`).
 */
import type { Shortcut } from '@workbench/keys';

export const STRIP_KEYS = {
	zoomIn: { press: ['+', '='], does: 'Zoom in on the time line' },
	zoomOut: { press: ['-', '_'], does: 'Zoom out of the time line' },
	whole: { press: ['0'], does: 'Show the whole recording' },
} as const satisfies Record<string, Shortcut>;

/** What the wheel does over the time strip, for the note over a group that lists its keys. */
export const STRIP_WHEEL = 'Over the time line the wheel scrolls in time, and with Ctrl it zooms.';
