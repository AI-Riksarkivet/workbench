/** The keys of the picture whose labels are drawn and changed (`EditableImage.svelte`), beside the stage's own
 *  (`STAGE_KEYS`): the table its handler asks, for a list of shortcuts of the app's own. */
import type { Shortcut } from '@workbench/keys';

/** While a drawing tool is held: the tool's, which one with nothing to do for a key lets pass. */
export const DRAW_KEYS = {
	cancel: { press: ['Escape'], does: 'Cancel what is being drawn' },
	finish: { press: ['Enter'], does: 'Finish a polygon, or a painted mask' },
	back: { press: ['Backspace'], does: 'Undo a polygon’s last vertex' },
} as const satisfies Record<string, Shortcut>;

/** While none is. */
export const SELECTED_KEYS = {
	remove: { press: ['Delete', 'Backspace'], does: 'Remove the selected label' },
} as const satisfies Record<string, Shortcut>;
