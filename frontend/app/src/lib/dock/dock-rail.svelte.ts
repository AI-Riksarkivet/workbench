/**
 * What the open dataset tells the sidebar, which the root layout builds and so sits outside the dataset page: its
 * panels (each one's name and why it cannot be fed), the ones shown, its saved views and which is active, why its
 * rows cannot be sent to a project, and what each of those rows does. A module and not a context for that reason,
 * as `dock-control.svelte.ts` is: the page attaches itself while it is mounted, through getters, so the sidebar reads
 * the page's own state as it changes and never a copy of it.
 */
import type { DatasetRows } from '#lib/nav.ts';

class DockRail {
	#attached = $state.raw<DatasetRows | null>(null);

	/** Attach the mounted dataset page; returns the detach. */
	attach(rows: DatasetRows): () => void {
		this.#attached = rows;
		return () => {
			if (this.#attached === rows) this.#attached = null;
		};
	}

	/** The dataset page mounted now, or null. */
	get current(): DatasetRows | null {
		return this.#attached;
	}
}

export const dockRail = new DockRail();
