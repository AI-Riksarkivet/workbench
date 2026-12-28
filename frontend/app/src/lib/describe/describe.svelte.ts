/**
 * The open dataset's description as it is read and written in the Schema panel: whether its pane is open, whether it is
 * being edited, and the answers given so far. A module, as `#lib/dock/dock-control.svelte.ts` is: the dock mounts the
 * panel afresh when it is moved, maximized or popped out, and the status bar opens the editor from outside it, so what
 * a person has answered lives with neither.
 *
 * After a save or a clear the dataset's facts, its suggestion and the reader's standing are read again and every load
 * runs again, so the page shows the dataset as it now is (media, or a plain table) without a reload; the layout mounts
 * the page afresh when that changes (`routes/datasets/[id]/+layout.svelte`).
 */
import { tick } from 'svelte';
import { invalidateAll } from '$app/navigation';
import { datasetFacts, datasetSchema } from '#lib/api/datasets.api.ts';
import {
	descriptorStanding,
	descriptorSuggestion,
	type Answers,
} from '#lib/api/descriptors.api.ts';
import { datasetView } from '#lib/api/explore.api.ts';
import { reading, versionsOf } from '#lib/api/reading.ts';
import { dockControl } from '#lib/dock/dock-control.svelte.ts';
import { failureText } from '#lib/failure.ts';

class Describing {
	/** The dataset whose description the Schema panel shows beside its tables, or null. */
	#open = $state<string | null>(null);
	/** The dataset whose description is being edited, or null. */
	#editing = $state<string | null>(null);
	/** What the person has answered in this edit; null until they answer anything. */
	given = $state.raw<Answers | null>(null);
	/** The role being answered: its columns are lit, and the ones it could take are picked with one press. */
	role = $state<string | null>(null);
	saving = $state(false);
	/** Why the last save was refused, and the role it names when it names one. */
	refusal = $state.raw<{ detail: string; choice: string | null } | null>(null);
	/** Why the dataset could not be read again after a save or a clear, which landed: the page says so. */
	#problem = $state.raw<{ dataset: string; text: string } | null>(null);
	/** The edit gave the panel the whole dock, which ending it takes back. */
	#widened = false;

	isOpen(dataset: string): boolean {
		return this.#open === dataset;
	}

	isEditing(dataset: string): boolean {
		return this.#editing === dataset;
	}

	/** Whether answers would be lost by leaving. */
	get unsaved(): boolean {
		return this.#editing !== null && this.given !== null;
	}

	problem(dataset: string): string | null {
		return this.#problem?.dataset === dataset ? this.#problem.text : null;
	}

	/** Show the description beside the tables, or put it away. */
	show(dataset: string, open = true): void {
		this.#open = open ? dataset : null;
	}

	/** Edit `dataset`'s description in its Schema panel, given the whole dock: the tables and the roles side by side. */
	edit(dataset: string): void {
		if (this.#editing !== dataset) this.#forget();
		this.#open = dataset;
		this.#editing = dataset;
		dockControl.focus('schema');
		if (dockControl.maximized !== 'schema') {
			this.#widened = true;
			dockControl.maximize('schema');
		}
	}

	/** End the edit, its answers dropped, and put the dock back as it stood. */
	stop(): void {
		this.#forget();
		if (this.#widened && dockControl.maximized === 'schema') dockControl.maximize(null);
		this.#widened = false;
	}

	#forget(): void {
		this.#editing = null;
		this.given = null;
		this.role = null;
		this.refusal = null;
	}

	/** A save or a clear landed: read the dataset again and show it as it now is. */
	async changed(dataset: string): Promise<void> {
		this.stop();
		this.#problem = null;
		// The dock's own change is drawn before the page is made afresh, which would lose it.
		await tick();
		try {
			await Promise.all([
				datasetFacts(dataset).refresh(),
				// Its tables are at the versions they were: only the description over them changed.
				datasetSchema(dataset).refresh(),
				descriptorSuggestion(dataset).refresh(),
				descriptorStanding(dataset).refresh(),
			]);
			// The descriptor is read only for a dataset that carries one: a plain table's would be refused.
			const facts = datasetFacts(dataset).current;
			if (facts?.stamped) await datasetView(dataset, versionsOf(facts)).refresh();
		} catch (err) {
			this.#problem = {
				dataset,
				text: `The change landed, but the dataset could not be read again (${failureText(err)}): reload the page.`,
			};
			return invalidateAll();
		}
		await reading.asRead(dataset, invalidateAll);
	}
}

export const describing = new Describing();
