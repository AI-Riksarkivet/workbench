/**
 * The keys a graph drawn is worked by while it has the focus, as the table its handler asks (`./GraphCanvas.svelte`) and
 * the sheet of shortcuts lists (`#lib/shell/shortcuts.svelte.ts`).
 */
import type { Shortcut } from '#lib/shell/shortcuts.svelte.ts';

export const GRAPH_KEYS = {
	move: {
		press: ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'],
		does: 'Go to the nearest node that way',
	},
	nudge: {
		press: ['Alt+ArrowLeft', 'Alt+ArrowUp', 'Alt+ArrowRight', 'Alt+ArrowDown'],
		does: 'Move it that way',
	},
	home: { press: ['Home'], does: 'Go to the best connected node' },
	select: { press: ['Enter'], does: 'Select it, and list its rows' },
	expand: { press: ['E'], does: 'Add its neighbours, or take them away again' },
	narrow: { press: ['N'], does: 'Show it and its neighbours alone, or everything again' },
	paths: { press: ['P'], does: 'Find the paths from it to another' },
	menu: { press: ['M', 'ContextMenu'], does: 'Open its menu' },
	back: { press: ['Mod+Z'], does: 'Go back a step on the graph' },
	forward: { press: ['Mod+Shift+Z'], does: 'Go forward to the step gone back from' },
	cancel: { press: ['Escape'], does: 'Stop picking where a node goes, or where its paths lead' },
} as const satisfies Record<string, Shortcut>;
