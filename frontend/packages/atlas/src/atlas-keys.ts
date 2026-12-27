/**
 * The keys a map is worked by while it or its legend has the focus, as the table its handler (`clearsSelection`) asks and
 * an app's list of shortcuts reads.
 */
import { pressed, type Shortcut } from '@workbench/keys';
import { controlTakes } from '@workbench/keys/owner';
import type { Attachment } from 'svelte/attachments';
import { on } from 'svelte/events';
import type { AtlasState } from './atlas-state.svelte.ts';

export const ATLAS_KEYS = {
	clear: { press: ['Escape'], does: 'Clear the selection' },
} as const satisfies Record<string, Shortcut>;

/** Escape anywhere in the element it is put on clears what is selected of `atlas`, before it closes anything of the
 *  page's; a field, or a popup open over it, has the key first. */
export const clearsSelection =
	(atlas: AtlasState): Attachment<HTMLElement> =>
	(node) =>
		on(node, 'keydown', (event) => {
			if (!pressed(event, ATLAS_KEYS.clear) || event.defaultPrevented || controlTakes(event))
				return;
			if (!atlas.hasSelection) return;
			event.preventDefault();
			atlas.clearSelection();
		});
