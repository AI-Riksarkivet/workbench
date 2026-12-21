/**
 * What the open dataset tells the sidebar, which the root layout builds and so sits outside the dataset page: its
 * panels (each one's name, icon and why it cannot be fed), the ones shown, and how a row brings one in front. A module
 * and not a context for that reason, as `dock-control.svelte.ts` is: the page attaches itself while it is mounted,
 * through getters, so the sidebar reads the page's own state as it changes and never a copy of it.
 */
import type { DatasetRows } from '#lib/nav.ts';

class DockRail {
	#attached = $state.raw<DatasetRows | null>(null);

	/** Attach the mounted dataset page; returns the detach. */
	attach(rows: DatasetRows): () => void {
		this.#attached = rows;
		// The page detaches as it is destroyed, inside the flush that updates the layout around it (a dataset's facts read
		// again remount it). Written then, the sidebar's rows would go after that flush had passed the `{#if}` holding
		// them while it still ran the list under it, which read rows that are gone. So the rows go once that flush is
		// done, unless another page attached meanwhile.
		return () => {
			queueMicrotask(() => {
				if (this.#attached === rows) this.#attached = null;
			});
		};
	}

	/** The dataset page mounted now, or null. */
	get current(): DatasetRows | null {
		return this.#attached;
	}
}

export const dockRail = new DockRail();
