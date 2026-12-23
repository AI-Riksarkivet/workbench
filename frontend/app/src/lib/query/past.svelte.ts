/**
 * The queries the reader ran on the open dataset, the newest first, kept in this browser under their own key
 * (`#lib/explore/browser-user-state.ts`), as their saved searches are: a reload has them again, and another person on the
 * same browser never does. What another tab ran is read in with each run. Where the browser keeps nothing they are held
 * while this page lives, and why is said.
 */
import { readUserStateDoc, writeUserStateDoc } from '#lib/explore/browser-user-state.ts';
import { readUserState } from '#lib/explore/user-state.ts';
import { pastOf, withRun, type PastQuery } from './history.ts';

class PastQueries {
	#dataset = '';
	list = $state.raw<readonly PastQuery[]>([]);
	/** Why they last no longer than this page; null where they do. */
	unkept = $state<string | null>(null);
	/** What {@link clear} forgot, which {@link restore} has back while the list is still open; null where it forgot none. */
	cleared = $state.raw<readonly PastQuery[] | null>(null);

	/** The page reads `dataset`: what was kept of it. */
	async open(dataset: string): Promise<void> {
		this.#dataset = dataset;
		this.list = [];
		this.cleared = null;
		const kept = await this.#read(dataset);
		if (this.#dataset === dataset) this.list = kept;
	}

	async record(dataset: string, run: PastQuery): Promise<void> {
		await this.#write(dataset, withRun(await this.#read(dataset), run));
	}

	async clear(): Promise<void> {
		const dataset = this.#dataset;
		this.cleared = await this.#read(dataset);
		this.unkept = null;
		await this.#write(dataset, []);
	}

	/** Have what was cleared back, under what was run since. */
	async restore(): Promise<void> {
		const dataset = this.#dataset;
		const since = await this.#read(dataset);
		const back = since.reduceRight(withRun, this.cleared ?? []);
		this.cleared = null;
		await this.#write(dataset, back);
	}

	/** What the browser holds of `dataset` now, else what this page does. */
	async #read(dataset: string): Promise<readonly PastQuery[]> {
		const read = await readUserState(`queries:${dataset}`, readUserStateDoc);
		this.unkept = read.status === 'unreadable' ? read.detail : null;
		if (read.status === 'unreadable') return this.#dataset === dataset ? this.list : [];
		return read.status === 'ok' ? pastOf(read.value) : [];
	}

	async #write(dataset: string, past: readonly PastQuery[]): Promise<void> {
		if (this.#dataset === dataset) this.list = past;
		// What could not be read is never written over: it may hold more than this page does.
		if (this.unkept !== null) return;
		const written = await writeUserStateDoc({ document: `queries:${dataset}`, value: past });
		if (!written.ok) this.unkept = written.detail;
	}
}

export const past = new PastQueries();
