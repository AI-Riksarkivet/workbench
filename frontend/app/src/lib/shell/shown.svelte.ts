/**
 * A part of the shell the open page fills (`status-bar.svelte.ts`, `header-part.svelte.ts`): a snippet of the page's,
 * and the plain values it is drawn from.
 *
 * THE RULE THAT MAKES IT SAFE: the snippet reads only the value it is called with, never the page's own state. The
 * shell draws it outside the page and goes on drawing it for a moment after the page is destroyed (until the flush
 * that destroyed it is done), when the page's props and deriveds would be read again from an address that is no
 * longer the page's. A value handed over is what the page last said, and stays so. Components the snippet renders hold
 * their own state, which lives as long as the shell draws them. A page shows a new value by calling `show` again (in
 * an `$effect`, whose teardown lets the old one go): the same owner's part is drawn on, with the new value.
 */
import type { Snippet } from 'svelte';

interface Entry {
	/** Who handed it over: one per component instance, the key the shell draws it afresh by. */
	owner: object;
	// The value's type is erased here and checked where it is handed over (`show`): the snippet is only ever called
	// with the value it came with.
	segments: Snippet<[never]>;
	value: unknown;
}

export class Shown {
	#shown = $state.raw<Entry | null>(null);

	/** Draw `segments` with `value`, for `owner` (an object of the component's own, made once per instance), until the
	 *  returned function is called. The owner and not the snippet is who it is: a snippet that reads no instance state
	 *  is one for every instance of its component (Svelte makes it once, at module level), so two pages of one kind
	 *  would hand over the same snippet. */
	show<T>(owner: object, segments: Snippet<[T]>, value: T): () => void {
		const entry: Entry = { owner, segments, value };
		this.#shown = entry;
		// A page is destroyed inside the flush that updates the shell around it; its part goes once that flush is done,
		// unless it, or another page, showed one meanwhile.
		return () => {
			queueMicrotask(() => {
				if (this.#shown === entry) this.#shown = null;
			});
		};
	}

	/** Who handed over what is drawn now, or null: the key the shell mounts it afresh by. */
	get owner(): object | null {
		return this.#shown?.owner ?? null;
	}

	/** The snippet drawn now, or null. */
	get segments(): Snippet<[unknown]> | null {
		return (this.#shown?.segments as Snippet<[unknown]> | undefined) ?? null;
	}

	/** The value the snippet drawn now is called with. */
	get value(): unknown {
		return this.#shown?.value;
	}
}
