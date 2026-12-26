/** What the workbench adds to the performance readout's readings (`@workbench/gpu/perf`, `perf=1`): its page's Arrow
 *  store, which a chip of its own shows on every page (`#lib/shell/StoreReadout.svelte`). */
import { store, type StoreStats } from '@workbench/arrow/store';
import type { PageReadings } from '@workbench/gpu/perf';

const STORE =
	'the page’s one store of Arrow answers: bytes are the response bodies its entries lie on (each counted once however many entries share it) and what was derived from them, an entry is one answer (its kind, its address and its version), held while a view shows it; decodes count the answers decoded (one under a version the store holds is not decoded again); evictions count the entries dropped past the budget, the least recently used that no view held';

export interface StoreReadings {
	/** The page's Arrow store: its budget, the bytes it holds, its entries (and how many a view holds, and of each kind)
	 *  and how many it evicted past the budget since the page started. */
	store: StoreStats & { about: string };
}

/** Every reading of a page of the workbench, as "Copy readings" copies it. */
export type WorkbenchReadings = PageReadings & StoreReadings;

export const storeReadings = (): StoreReadings => ({ store: { about: STORE, ...store.stats() } });
