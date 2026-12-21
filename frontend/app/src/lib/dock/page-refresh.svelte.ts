/**
 * The open dataset page's one Refresh: the status bar's (`./DatasetStatus.svelte`), which reads the dataset again at its
 * latest versions and mounts the dock afresh on them. The bar offers it here while it is shown, so a panel whose read
 * met a version cleanup removed (`./VersionGoneNote.svelte`) presses the same Refresh, never one of its own.
 */

class PageRefresh {
	#action = $state.raw<(() => Promise<void>) | null>(null);
	/** A Refresh is under way, from the bar or a panel. */
	refreshing = $state(false);

	/** Whether the page offers a Refresh now. */
	get offered(): boolean {
		return this.#action !== null;
	}

	/** Offer `action` as the page's Refresh until the returned function withdraws it. */
	offer(action: () => Promise<void>): () => void {
		this.#action = action;
		return () => {
			if (this.#action === action) this.#action = null;
		};
	}

	/** Press the page's Refresh; its outcome is the bar's to say. */
	run(): void {
		const action = this.#action;
		if (action !== null && !this.refreshing) void action();
	}
}

export const pageRefresh = new PageRefresh();
