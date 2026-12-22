/**
 * The item the Neighbours tab lists the nearest of, and the read of them. Held here and not in the panel, which the dock
 * mounts again whenever it moves (the dock's panel rule).
 *
 * The tab asks only while it is in front (its panel is mounted), and of the item the inspector is about. An item that is
 * already in the list does not change it: a neighbour opened from the list, the map or the results leaves the list on the
 * item it was asked of, until the reader asks of the new one (`ask`).
 */
import type { Hit } from '@workbench/explorer-api';
import { activeTable, activeView } from '@workbench/explorer-api/descriptor';
import { neighboursOf } from '#lib/api/explore.api.ts';
import { reading } from '#lib/api/reading.ts';
import { hitKey } from './utils.ts';

/** How many neighbours a list opens with, and how many it lists at most (the viewer's bound). */
export const NEAREST = 24;
export const NEAREST_MOST = 100;

class Neighbours {
	/** The item the list is of. */
	of = $state.raw<Hit | null>(null);
	/** How many are asked for. */
	n = $state(NEAREST);
	#dataset: string | null = null;
	/** The items listed, by key. */
	#listed: ReadonlySet<string> = new Set();

	/** List the items nearest `item`. */
	ask(item: Hit): void {
		this.#dataset = activeView().id;
		this.of = item;
		this.n = NEAREST;
		this.#listed = new Set();
	}

	/** The inspector is about `item` now: the list is of it, unless it is one the list holds. */
	follow(item: Hit | null): void {
		if (item === null) {
			this.of = null;
			return;
		}
		const key = hitKey(item);
		const stays =
			this.of !== null &&
			this.#dataset === activeView().id &&
			(hitKey(this.of) === key || this.#listed.has(key));
		if (!stays) this.ask(item);
	}

	/** The list holds the items of `keys`. */
	holds(keys: readonly string[]): void {
		this.#listed = new Set(keys);
	}

	/** Why `item` has no neighbours to ask for, or null: only the rows of the dataset's default search are compared. */
	refused(item: Hit): string | null {
		const view = activeView();
		const searched = view.defaultSearchTable?.row_table ?? null;
		// A hit names the search that found it, not a table (`search.services.postprocess`).
		const search = typeof item['_table'] === 'string' ? item['_table'] : activeTable();
		const table = view.searchTable(search)?.row_table ?? null;
		return table === null || searched === null || table === searched
			? null
			: `Only the rows of ${searched} are compared, and this one is a row of ${table}.`;
	}

	/** The read of the list, at the versions the page reads; null while nothing is asked. */
	read() {
		const of = this.of;
		if (of === null || this.refused(of) !== null) return null;
		const view = activeView();
		return neighboursOf({
			dataset: view.id,
			key: view.keyFields.map((field) => String(of[field] ?? '')),
			n: this.n,
			at: reading.at(view.id),
		});
	}
}

export const neighbours = new Neighbours();
