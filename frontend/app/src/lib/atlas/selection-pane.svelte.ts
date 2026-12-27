/**
 * How the reader left what stands beside a map's points: its legend, shown or not once they have said, and the pane of its
 * selection, open or closed under the docked map and under the maximized one, and what it shows there. One for every map, in this browser's `localStorage` beside the widths of its panes
 * (`MapPanes.svelte`), so a panel moved, popped out or opened tomorrow has it as it was left. It says nothing of what was
 * selected. A reader who left none has the rows under a maximized map and nothing under a docked one.
 */
import type { Shows } from './SelectionSwitch.svelte';

const KEY = 'workbench-atlas-selection';

interface Kept {
	docked: boolean;
	maximized: boolean;
	shows: Shows;
	legend: boolean | null;
}

function read(): Kept {
	let kept: Partial<Record<keyof Kept, unknown>> = {};
	try {
		kept = Object(JSON.parse(localStorage.getItem(KEY) ?? '{}'));
	} catch {
		// Storage refused, or text of another's: as if nothing was left.
	}
	return {
		docked: kept.docked === true,
		maximized: kept.maximized !== false,
		shows: kept.shows === 'statistics' ? 'statistics' : 'items',
		legend: typeof kept.legend === 'boolean' ? kept.legend : null,
	};
}

class SelectionPane {
	#kept = $state.raw<Kept>(read());

	#keep(change: Partial<Kept>): void {
		this.#kept = { ...this.#kept, ...change };
		try {
			localStorage.setItem(KEY, JSON.stringify(this.#kept));
		} catch {
			// Kept for this page's life alone.
		}
	}

	/** Whether the statistics stand open under the docked map. */
	get docked(): boolean {
		return this.#kept.docked;
	}
	set docked(open: boolean) {
		this.#keep({ docked: open });
	}

	/** Whether the pane stands open under the maximized map. */
	get maximized(): boolean {
		return this.#kept.maximized;
	}
	set maximized(open: boolean) {
		this.#keep({ maximized: open });
	}

	/** What the maximized map's pane shows. */
	get shows(): Shows {
		return this.#kept.shows;
	}
	set shows(next: Shows) {
		this.#keep({ shows: next });
	}

	/** Whether the legend shows; null until the reader has said, when a wide map shows it (`AtlasMap`). */
	get legend(): boolean | null {
		return this.#kept.legend;
	}
	set legend(open: boolean | null) {
		this.#keep({ legend: open });
	}
}

export const selectionPane = new SelectionPane();
