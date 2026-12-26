/**
 * The keys a graph drawn is worked by while it has the focus, as the table its handler asks (`./GraphCanvas.svelte`) and an
 * app's list of shortcuts reads.
 */
import type { Shortcut } from '@workbench/keys';

const KEYS = {
	move: {
		press: ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'],
		does: 'Go to the nearest one that way',
	},
	nudge: {
		press: ['Alt+ArrowLeft', 'Alt+ArrowUp', 'Alt+ArrowRight', 'Alt+ArrowDown'],
		does: 'Move it that way',
	},
	home: { press: ['Home'], does: 'Go to the best connected one' },
	select: { press: ['Enter'], does: 'Select it' },
	expand: { press: ['E'], does: 'Add its neighbours, or take them away again' },
	narrow: { press: ['N'], does: 'Show it and its neighbours alone, or everything again' },
	paths: { press: ['P'], does: 'Find the paths from it to another' },
	menu: { press: ['M', 'ContextMenu'], does: 'Open its menu' },
	back: { press: ['Mod+Z'], does: 'Go back a step on the graph' },
	forward: { press: ['Mod+Shift+Z'], does: 'Go forward to the step gone back from' },
	cancel: { press: ['Escape'], does: 'Stop picking where it goes' },
} as const satisfies Record<string, Shortcut>;

/** A graph's keys: those of what it cannot be asked are not among them. */
export type GraphKeys = Record<Exclude<keyof typeof KEYS, 'expand' | 'paths'>, Shortcut> &
	Partial<Record<'expand' | 'paths', Shortcut>>;

/** The keys of a graph that can ask what `expands` and `findsPaths` say; `picks`, what picking a node does in the app, in
 *  words, where that is more than selecting it. */
export function graphKeys(
	{ expands, findsPaths }: { readonly expands: boolean; readonly findsPaths: boolean },
	picks: string = KEYS.select.does,
): GraphKeys {
	const { move, nudge, home, select, expand, narrow, paths, menu, back, forward, cancel } = KEYS;
	// In the order they are listed in.
	return {
		move,
		nudge,
		home,
		select: { ...select, does: picks },
		...(expands && { expand }),
		narrow,
		...(findsPaths && { paths }),
		menu,
		back,
		forward,
		cancel: findsPaths
			? { ...cancel, does: 'Stop picking where it goes, or where its paths lead' }
			: cancel,
	};
}
