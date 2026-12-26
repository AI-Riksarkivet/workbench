/**
 * A dataset page's keys, as tables its handlers ask and the sheet of shortcuts lists
 * (`#lib/shell/shortcuts.svelte.ts`): the page's own, and the Player's while it has the focus.
 */
import { STAGE_KEYS } from '@workbench/image';
import { STRIP_KEYS, STRIP_WHEEL } from '#lib/media/media-keys.ts';
import type { Shortcut } from '@workbench/keys';
import type { ShortcutGroup } from '#lib/shell/shortcuts.svelte.ts';

export const DATASET_KEYS = {
	search: { press: ['/'], does: 'Search this dataset' },
	close: { press: ['Escape'], does: 'Close the open item' },
} as const satisfies Record<string, Shortcut>;

/** A document of pages. */
export const PAGE_KEYS = {
	next: { press: ['ArrowRight', 'PageDown'], does: 'Next page' },
	previous: { press: ['ArrowLeft', 'PageUp'], does: 'Previous page' },
	first: { press: ['Home'], does: 'First page' },
	last: { press: ['End'], does: 'Last page' },
} as const satisfies Record<string, Shortcut>;

/** A recording or a film. */
export const PLAY_KEYS = {
	play: { press: ['Space', 'K'], does: 'Play or pause' },
	on: { press: ['ArrowRight'], does: 'Five seconds on' },
	back: { press: ['ArrowLeft'], does: 'Five seconds back' },
	mute: { press: ['M'], does: 'Mute, or let it sound' },
} as const satisfies Record<string, Shortcut>;

export const FULLSCREEN: Shortcut = { press: ['F'], does: 'Fill the screen, or leave it' };

/** The Player's keys for what is open in it: `pages`, a document of several; `time`, what plays; `picture`, one still. */
export function playerShortcuts(shown: 'pages' | 'picture' | 'time' | null): ShortcutGroup[] {
	if (shown === null) return [];
	return [
		{
			heading: 'The Player',
			note: `While the Player has the focus.${shown === 'time' ? ` ${STRIP_WHEEL}` : ''}`,
			items: [
				...(shown === 'pages' ? Object.values(PAGE_KEYS) : []),
				...(shown === 'time'
					? [...Object.values(PLAY_KEYS), ...Object.values(STRIP_KEYS)]
					: Object.values(STAGE_KEYS)),
				FULLSCREEN,
			],
		},
	];
}
