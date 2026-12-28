<script lang="ts">
	/**
	 * The queries saved by name in the dataset's views, in a popover of the Query panel's toolbar: those of the view applied
	 * first, each put in the editor with its values or run as well, and what is written now saved beside them, in one of the
	 * reader's views or in a new one. A view's link holds the queries the view had when it was shared, and whoever opens it
	 * runs them as themselves.
	 */
	import { tick } from 'svelte';
	import { Bookmark } from '@lucide/svelte';
	import { Button, buttonVariants } from '@ui-kit/core/button';
	import { Input } from '@ui-kit/core/input';
	import * as Popover from '@ui-kit/core/popover';
	import { Select } from '@ui-kit/core/select';
	import { LONGEST } from '#lib/field-limits.ts';
	import type { Asked } from '#lib/api/query.api.ts';
	import FitTip from '#lib/dock/FitTip.svelte';
	import type { DockViews } from '#lib/dock/views.svelte.ts';
	import { afterClosing } from './after-closing.ts';
	import { consoles } from './query.svelte.ts';
	import QueryRow from './QueryRow.svelte';
	import { overfull, withQuery, type SavedQuery } from './saved.ts';

	let {
		views,
		ontake,
		onrun,
	}: { views: DockViews; ontake: (asked: Asked) => void; onrun: (asked: Asked) => void } = $props();

	const id = $props.id();
	const WHAT = 'Queries saved in this dataset’s views';
	/** A new view, among those a query can be saved in. */
	const NEW = '';

	let open = $state(false);
	const { choose, onCloseAutoFocus } = afterClosing();
	function done(act: () => void): void {
		choose(act);
		open = false;
	}

	const holding = $derived(views.queries);
	let name = $state('');
	let viewName = $state('');
	let nameField = $state<HTMLInputElement | null>(null);
	let viewField = $state<HTMLInputElement | null>(null);
	/** The view the reader chose to save it in, while this is open. */
	let chosen = $state<string | null>(null);
	/** The view it is saved in: the one chosen, else the reader's own applied now, else one that holds queries already. */
	const into = $derived(chosen ?? views.active?.id ?? holding.find(({ own }) => own)?.id ?? NEW);
	const query = $derived({ name: name.trim(), asked: consoles.current.asked } satisfies SavedQuery);
	const held = $derived(holding.find((view) => view.id === into)?.queries ?? []);
	const replaces = $derived(held.some((other) => other.name === query.name));
	const refusal = $derived(overfull(withQuery(held, query)));
	const unsavable = $derived(query.asked.text.trim() === '' || refusal !== null || views.busy);

	/** A query taken out of a view, and where it stood among its queries. */
	interface TakenOut {
		view: string;
		query: SavedQuery;
		at: number;
	}
	/** What the last act did, or why it did nothing; a query taken out can be put back. */
	let said = $state.raw<{ text: string; back?: TakenOut } | null>(null);
	const nameOf = (view: string): string => views.views.find((v) => v.id === view)?.name ?? '';
	const failed = () => ({ text: views.lastError ?? 'It was not saved.' });

	/** Say that `what` has no name yet, in whose field it is written next. */
	function askName(what: string, field: HTMLInputElement | null): void {
		said = { text: `Give the ${what} a name first.` };
		field?.focus();
	}

	async function save(): Promise<void> {
		if (unsavable) return;
		const where = into === NEW ? viewName.trim() : nameOf(into);
		if (query.name === '') return askName('query', nameField);
		if (where === '') return askName('new view', viewField);
		const done = replaces ? 'Replaced' : 'Saved';
		const saved =
			into === NEW ? await views.saveAs(where, [query]) : await views.keepQuery(into, query);
		const shared = views.shared.some((view) => view.name === where);
		said = saved
			? {
					text: `${done} in ${where}.${shared ? ' A link made before does not hold it: share the view again.' : ''}`,
				}
			: failed();
		if (saved) {
			// A new one is the view applied, and what is saved next goes there too.
			if (into === NEW) chosen = null;
			name = viewName = '';
		}
		// The button that was pressed turned itself off, and let go of the focus.
		nameField?.focus();
	}

	async function takeOut(back: TakenOut): Promise<void> {
		const { view, query } = back;
		const out = await views.takeOutQuery(view, query.name);
		said = out ? { text: `${query.name} was taken out of ${nameOf(view)}.`, back } : failed();
		// Its row is gone, with the button that had the focus.
		await tick();
		nameField?.focus();
	}

	async function putBack({ view, query, at }: TakenOut): Promise<void> {
		said = (await views.keepQuery(view, query, at))
			? { text: `${query.name} is back in ${nameOf(view)}.` }
			: failed();
		nameField?.focus();
	}
</script>

<Popover.Root bind:open onOpenChange={() => (said = chosen = null)}>
	<FitTip tip={WHAT}>
		{#snippet control(props)}
			<Popover.Trigger
				{...props}
				class={buttonVariants({ variant: 'ghost', size: 'xs' })}
				aria-label="Saved"
			>
				<Bookmark /><span data-fit-word>Saved</span>
			</Popover.Trigger>
		{/snippet}
	</FitTip>
	<Popover.Content
		align="start"
		class="flex max-h-[min(28rem,var(--bits-popover-content-available-height))] w-96 flex-col text-xs"
		role="dialog"
		aria-label={WHAT}
		{onCloseAutoFocus}
	>
		{#if views.phase === 'unreadable'}
			<p class="text-destructive-ink p-3">
				Your saved views could not be read, nor the queries in them. They have not been changed.
			</p>
		{:else}
			<form
				class="border-border grid grid-cols-[minmax(0,1fr)_auto] gap-2 border-b p-3"
				aria-label="Save this query"
				onsubmit={(event) => {
					event.preventDefault();
					void save();
				}}
			>
				<Input
					bind:ref={nameField}
					bind:value={name}
					size="sm"
					placeholder="Save this query as…"
					autocomplete="off"
					maxlength={LONGEST.viewName}
					aria-label="Name of the query"
				/>
				<Button type="submit" size="sm" disabled={unsavable}>{replaces ? 'Replace' : 'Save'}</Button
				>
				<div class="col-span-2 flex items-center gap-2">
					<span class="text-muted-foreground shrink-0">in</span>
					{#if views.views.length > 0}
						<Select
							size="sm"
							value={into}
							onValueChange={(view) => (chosen = view)}
							options={[
								...views.views.map((view) => ({ value: view.id, label: view.name })),
								{ value: NEW, label: 'A new view' },
							]}
							ariaLabel="The view it is saved in"
						/>
					{/if}
					{#if into === NEW}
						<Input
							bind:ref={viewField}
							bind:value={viewName}
							size="sm"
							class="min-w-0 flex-1"
							placeholder={views.views.length > 0 ? 'Its name…' : 'a new view, named…'}
							autocomplete="off"
							maxlength={LONGEST.viewName}
							aria-label="Name of the new view"
						/>
					{/if}
				</div>
				{#if refusal !== null}
					<p class="text-destructive-ink col-span-2">It is not saved there: {refusal}.</p>
				{/if}
			</form>
		{/if}
		<!-- It stands before it has words, so that a screen reader says them as they come. -->
		<div class={['flex items-center gap-2 px-3', said !== null && 'border-border border-b py-1.5']}>
			<span role="status">{said?.text ?? ''}</span>
			{#if said?.back}
				{@const { back } = said}
				<Button
					variant="secondary"
					size="xs"
					class="ml-auto shrink-0"
					onclick={() => void putBack(back)}>Undo</Button
				>
			{/if}
		</div>
		<div class="min-h-0 flex-1 overflow-y-auto p-1">
			{#each holding as view (view.id)}
				<p id="{id}-{view.id}" class="text-muted-foreground truncate px-2 pt-1.5 pb-0.5">
					{view.name}
				</p>
				<ul aria-labelledby="{id}-{view.id}">
					{#each view.queries as saved, at (saved.name)}
						{@const { asked } = saved}
						<QueryRow
							{asked}
							name={saved.name}
							refusal={consoles.refusalOf(asked.language)}
							ontake={() => done(() => ontake(asked))}
							onrun={() => done(() => onrun(asked))}
							ondrop={view.own
								? () => void takeOut({ view: view.id, query: saved, at })
								: undefined}
						/>
					{/each}
				</ul>
			{:else}
				{#if views.phase !== 'unreadable'}
					<p class="text-muted-foreground p-2">
						A query is saved in a view of this dataset. A link made of the view afterwards holds it
						too, and whoever opens it runs the query as themselves.
					</p>
				{/if}
			{/each}
		</div>
	</Popover.Content>
</Popover.Root>
