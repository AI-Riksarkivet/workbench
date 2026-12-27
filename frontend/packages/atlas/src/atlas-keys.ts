/**
 * The keys a map is worked by while it or its legend has the focus, as the table its handler asks (`./AtlasMap.svelte`) and
 * an app's list of shortcuts reads.
 */
import type { Shortcut } from '@workbench/keys';

export const ATLAS_KEYS = {
	clear: { press: ['Escape'], does: 'Clear the selection' },
} as const satisfies Record<string, Shortcut>;
