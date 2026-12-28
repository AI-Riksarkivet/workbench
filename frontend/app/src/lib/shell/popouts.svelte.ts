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

/**
 * A layer of the page's own (the palette, the sheet of shortcuts), drawn in the document it is asked for in, before the
 * reader: the page's window may stay behind a popped-out one, since `focus()` is a request a browser may refuse
 * (https://html.spec.whatwg.org/#dom-window-focus), and Chrome refuses it of a window with no press of its own that asks
 * for itself (`DOMWindow::focus`, Chromium's `dom_window.cc`).
 */
export class PageLayer {
	open = $state(false);
	#asked = $state.raw<Document | null>(null);

	/** The document it is drawn in. */
	get in(): Document {
		return this.#asked ?? document;
	}
	/** Open it in `where`, the page's document unless it says another. */
	show(where: Document = document): void {
		this.#asked = where;
		this.open = true;
	}
	/** Close it with the popped-out window it is drawn in. For the component that draws it to call as it is set up. */
	closeWithItsWindow(): void {
		$effect(() => {
			const own = this.in.defaultView;
			if (this.open && own !== null && own !== window)
				return on(own, 'pagehide', () => (this.open = false));
		});
	}
}

/** The command palette (`command-palette.svelte`). */
export const palette = new PageLayer();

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
