/**
 * The versions the open dataset's page reads its tables at: its facts' tables, `name@version` joined
 * (`GET /api/datasets/{id}`). Part of the identity of what is held of that dataset's data across the panels (a signed
 * media link, the graph's subgraph, entity and matches), so an answer read at other versions is never served for it,
 * and a page read again at newer versions reads each one again. Set by the dataset page as it opens the dataset
 * (`#lib/dock/open-dataset.ts`).
 *
 * Plain state, read when a read is keyed: a page reading other versions is mounted afresh on them, so nothing needs to
 * follow it.
 *
 * Whether an open is the status bar's Refresh is SAID, never inferred: the layout's Refresh marks it (`refreshing`)
 * before it reads the page again, and the next open of that dataset takes the mark. Any other open, a dataset opened
 * again from its link at newer versions included, opens it as a dataset opens.
 */
import type { DatasetFacts } from './datasets.api.ts';

/** `facts`' tables at their versions, as one key: the same tables at the same versions are the same key. */
export function readingOf(facts: Pick<DatasetFacts, 'tables'> | null): string {
	return Object.entries(facts?.tables ?? {})
		.map(([name, info]) => `${name}@${info.version}`)
		.sort()
		.join(',');
}

class Reading {
	#dataset: string | null = null;
	#at = '';
	/** The dataset the Refresh under way reads again, until its open takes the mark. */
	#refreshing: string | null = null;
	/** Whether the last `set` was a Refresh's open. */
	#refreshed = false;

	/** The status bar's Refresh of `dataset` is about to read the page again: its next open keeps what the reader had. */
	refreshing(dataset: string): void {
		this.#refreshing = dataset;
	}

	/** The Refresh of `dataset` is done, opened or not: a later open is no Refresh's. */
	refreshDone(dataset: string): void {
		if (this.#refreshing === dataset) this.#refreshing = null;
	}

	/** Read `dataset` at `at` from now on. Whether this open is the Refresh of the dataset the page already read. */
	set(dataset: string, at: string): boolean {
		const refreshed = this.#refreshing === dataset && this.#dataset === dataset;
		if (this.#refreshing === dataset) this.#refreshing = null;
		this.#dataset = dataset;
		this.#at = at;
		this.#refreshed = refreshed;
		return refreshed;
	}

	/** Whether `dataset` was last opened by the status bar's Refresh (the page mounted again on it), so the page keeps
	 *  what the reader had rather than opening as the dataset opens (its default view). */
	refreshed(dataset: string): boolean {
		return this.#dataset === dataset && this.#refreshed;
	}

	/** The versions `dataset` is read at, or '' for a dataset the page does not read. */
	at(dataset: string): string {
		return this.#dataset === dataset ? this.#at : '';
	}
}

export const reading = new Reading();
