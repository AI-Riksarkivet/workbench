/**
 * Whether the open dataset's "Describe this dataset" dialog is open: a module, as `#lib/dock/dock-control.svelte.ts`
 * is, since the dock's menu and the bar above it open the dialog the dataset page mounts.
 *
 * After a save or a clear the dataset's facts, its suggestion and the reader's standing are read again and every load
 * runs again, so the page shows the dataset as it now is (media, or a plain table) without a reload; the layout mounts
 * the page afresh when that changes (`routes/datasets/[id]/+layout.svelte`).
 */
import { invalidateAll } from '$app/navigation';
import { datasetFacts } from '#lib/api/datasets.api.ts';
import { descriptorStanding, descriptorSuggestion } from '#lib/api/descriptors.api.ts';
import { datasetView } from '#lib/api/explore.api.ts';
import { versionsOf } from '#lib/api/reading.ts';

/** Whether a person's description applies here at all: one its pipeline or the deployment describes never takes one. */
export const personal = (declaredBy: string | null): boolean =>
	declaredBy !== 'stamp' && declaredBy !== 'file';

class Describing {
	/** The dataset whose dialog is open, or null. */
	open = $state<string | null>(null);
	/** Why the dataset could not be read again after a save or a clear, which landed: the page says so. */
	#problem = $state<{ dataset: string; text: string } | null>(null);

	problem(dataset: string): string | null {
		return this.#problem?.dataset === dataset ? this.#problem.text : null;
	}

	/** A save or a clear landed: read the dataset again and show it as it now is. */
	async changed(dataset: string): Promise<void> {
		this.open = null;
		this.#problem = null;
		try {
			await Promise.all([
				datasetFacts(dataset).refresh(),
				descriptorSuggestion(dataset).refresh(),
				descriptorStanding(dataset).refresh(),
			]);
			// The descriptor is read only for a dataset that carries one: a plain table's would be refused.
			const facts = datasetFacts(dataset).current;
			if (facts?.stamped) await datasetView(dataset, versionsOf(facts)).refresh();
		} catch (err) {
			const why = err instanceof Error ? err.message : String(err);
			this.#problem = {
				dataset,
				text: `The change landed, but the dataset could not be read again (${why}): reload the page.`,
			};
		}
		await invalidateAll();
	}
}

export const describing = new Describing();
