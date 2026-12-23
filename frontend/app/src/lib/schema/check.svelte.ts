/**
 * "Check this dataset", as the Schema panel runs it: whether its pane is open, the run under way, and the last report,
 * with what it was made of. A module, as `#lib/describe/describe.svelte.ts` is, since the dock mounts the panel afresh when it
 * is moved or maximized. Nothing runs until {@link Checking.run} is called: a check reads whole columns, so a person asks
 * for each, and may stop it.
 */
import { checkDataset, type DatasetSchema, type IntegrityReport } from '#lib/api/datasets.api.ts';
import { CANCELLED } from '#lib/api/read-log.svelte.ts';

/** What a report was made of: the description whose columns it read. Its tables' versions are in the report. */
const describedBy = (schema: DatasetSchema): string => JSON.stringify(schema.description);

class Checking {
	/** The dataset whose report the Schema panel shows beside its tables, or null. */
	#open = $state<string | null>(null);
	#made = $state.raw<{ dataset: string; report: IntegrityReport; described: string } | null>(null);
	#running = $state.raw<{ dataset: string; stop: AbortController } | null>(null);
	/** Why the last run gave no report, as the viewer said it. */
	#failure = $state.raw<{ dataset: string; detail: string } | null>(null);

	isOpen(dataset: string): boolean {
		return this.#open === dataset;
	}

	show(dataset: string, open = true): void {
		this.#open = open ? dataset : null;
	}

	running(dataset: string): boolean {
		return this.#running?.dataset === dataset;
	}

	failure(dataset: string): string | null {
		return this.#failure?.dataset === dataset ? this.#failure.detail : null;
	}

	report(dataset: string): IntegrityReport | null {
		return this.#made?.dataset === dataset ? this.#made.report : null;
	}

	/** Why the report is not of what `schema` shows now, or null where it is: a table read at another version since, or
	 *  another description. */
	outdated(schema: DatasetSchema): string | null {
		const made = this.#made;
		if (made?.dataset !== schema.id) return null;
		if (made.described !== describedBy(schema)) return 'The description has changed since.';
		const moved = schema.tables.filter((table) => {
			const at = made.report.tables[table.name];
			return at && (at.version !== table.version || at.committed_at !== table.committed_at);
		});
		return moved.length > 0
			? `The page reads ${moved.map((table) => table.name).join(', ')} at another version now.`
			: null;
	}

	/** Check the dataset `schema` is of, as the page reads it now; a run already under way is stopped. */
	async run(schema: DatasetSchema): Promise<void> {
		this.#running?.stop.abort();
		const run = { dataset: schema.id, stop: new AbortController() };
		this.#open = schema.id;
		this.#running = run;
		this.#failure = null;
		const described = describedBy(schema);
		const result = await checkDataset(schema.id, run.stop.signal);
		if (this.#running !== run) return;
		this.#running = null;
		if (result.ok) this.#made = { dataset: schema.id, report: result.data, described };
		else this.#failure = { dataset: schema.id, detail: result.detail };
	}

	/** Stop the run under way, as the person asks: the viewer stops reading once nobody waits. */
	stop(): void {
		this.#running?.stop.abort(CANCELLED);
		this.#running = null;
	}
}

export const checking = new Checking();
