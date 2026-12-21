/**
 * What the open page puts in the header beside its name in the path: a dataset's view picker. The shell draws it and
 * knows nothing of what it is, so a shared module stays free of either half of the product; the page that owns the
 * control hands it over as a snippet while it is mounted, as it names its crumbs (`crumb-names.svelte.ts`). A module
 * and not a context because the header sits outside the page, in the root layout's shell.
 */
import type { Snippet } from 'svelte';

class HeaderPart {
	#attached = $state.raw<Snippet | null>(null);

	/** Show `part` beside the page's name until the returned function is called. */
	attach(part: Snippet): () => void {
		this.#attached = part;
		// A page is destroyed inside the flush that updates the shell around it; its part goes once that flush is done,
		// unless another page attached one meanwhile (as the sidebar's rows do, `#lib/dock/dock-rail.svelte.ts`).
		return () => {
			queueMicrotask(() => {
				if (this.#attached === part) this.#attached = null;
			});
		};
	}

	/** The part shown now, or null. */
	get current(): Snippet | null {
		return this.#attached;
	}
}

export const headerPart = new HeaderPart();
