/**
 * The windows panels were popped out into, where the keys every page answers to are heard as they are in the page: the
 * page's own listeners hear nothing of another window's.
 */
import { untrack } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import { on } from 'svelte/events';
import { SvelteSet } from 'svelte/reactivity';

const windows = new SvelteSet<Window>();

/** Name the window the panel `node` is drawn in, where it is not the page's own. */
export const inItsWindow: Attachment<HTMLElement> = (node) => {
	const own = node.ownerDocument.defaultView;
	if (own === null || own === window) return;
	untrack(() => windows.add(own));
	return () => void windows.delete(own);
};

/** Hear `keydown` in every popped-out window while the component calling this is mounted. */
export function hearKeysInPopouts(
	heard: (event: KeyboardEvent) => void,
	options?: { capture: boolean },
): void {
	$effect(() => {
		const off = [...windows].map((popout) => on(popout, 'keydown', heard, options));
		return () => off.forEach((stop) => stop());
	});
}
