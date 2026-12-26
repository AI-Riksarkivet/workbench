<script lang="ts">
	/**
	 * What the status bar says of a dataset no description applies to, or one that applies in part (`#lib/dock/status.ts`):
	 * that its columns are not described yet, or that its description, or part of it, could not be used. Its detail says
	 * what that means for the reader, or which parts, and opens the description beside the tables it describes, in the
	 * Schema panel, where it is read, set and cleared (`DescriptionPane.svelte`). Nothing is said here of a dataset its
	 * description fits, nor of one the page's Schema panel says it of, at its own foot with the same act (`told`). Whether
	 * the reader may describe it is asked only where that would change what is said, and is the annotator's answer
	 * (`GET /descriptors/{dataset}`, its write check run as a save would run it): one who may is offered the act in the bar
	 * itself; one who may not is told why, in the words a refused save would answer. A change that landed and could not be
	 * read again is said in the bar itself. Drawn by the shell from the facts the page handed over
	 * (`#lib/shell/shown.svelte.ts`).
	 */
	import { Button } from '@ui-kit/core/button';
	import StatusSegment from '#lib/shell/status-segment.svelte';
	import type { DatasetFacts } from '#lib/api/datasets.api.ts';
	import { descriptorStanding } from '#lib/api/descriptors.api.ts';
	import { failureText } from '#lib/failure.ts';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import { reasonsOf, undescribed } from '#lib/dock/status.ts';
	import { asSentence } from '#lib/words.ts';
	import { describing } from './describe.svelte.ts';

	let {
		facts,
		told,
	}: {
		facts: DatasetFacts;
		/** Whether the page says it already: its Schema panel is shown. */
		told: boolean;
	} = $props();

	/** Asked by the dataset's id and whether the bar speaks of it, and by nothing else: the bar is handed its facts anew
	 *  whenever a check for newer versions answers, and the annotator opens the dataset and asks the lakehouse each time it is
	 *  asked. */
	const id = $derived(facts.id);
	const speaks = $derived(!told && undescribed(facts)?.act != null);
	const read = $derived(speaks ? descriptorStanding(id) : null);
	const standing = $derived(read?.current ?? null);
	const record = $derived(standing?.record ?? null);
	const said = $derived(undescribed(facts, record?.dead ?? false));
	const problem = $derived(describing.problem(facts.id));
</script>

{#snippet detail(close: () => void)}
	{#if standing && !standing.may_set}
		<p class="text-foreground">
			<span data-testid="describe-refusal">{asSentence(standing.refusal ?? '')}</span>
		</p>
	{/if}
	{#if record?.dead}
		<p>
			The description {record.set_by} set names a table that is not there, so it applies to nobody: describe
			it again, or clear it in the Schema panel.
		</p>
	{:else if facts.stamped}
		<p>
			{facts.as_of
				? 'The dataset is described as it is now, and these parts did not fit its tables then:'
				: 'These parts do not fit the tables and are left out. The rest is used:'}
		</p>
		<ul class="text-foreground list-disc pl-4">
			{#each reasonsOf(facts.left_out) as why (why)}<li>{why}</li>{/each}
		</ul>
	{:else if facts.problem !== null}
		<p>Its description could not be used: {facts.problem}.</p>
	{:else}
		<p>
			Nobody has said yet which of its columns hold pictures, sound or text, and which of its rows
			are its items. Until then its tables are shown as they are, and their rows cannot be sent to a
			project.
		</p>
	{/if}
	{#if read?.error && !standing}
		<p class="text-destructive" role="alert" data-testid="describe-refusal">
			Whether you may describe it could not be read: {failureText(read.error)}
		</p>
	{/if}
	<Button
		size="xs"
		variant="secondary"
		class="self-start"
		onclick={() => {
			close();
			describing.show(facts.id);
			dockControl.focus('schema');
		}}>Show in Schema</Button
	>
{/snippet}

{#if said && !told}
	<div class="flex h-full min-w-0 shrink-0 items-center">
		<StatusSegment
			tone={said.unused ? 'warning' : null}
			{detail}
			detailLabel="Description"
			label={said.text}>{said.text}</StatusSegment
		>
		{#if standing?.may_set && !describing.isEditing(facts.id)}
			<Button
				size="xs"
				variant="ghost"
				class="mr-2"
				onclick={() => {
					describing.edit(facts.id);
				}}>{said.act}</Button
			>
		{/if}
	</div>
{/if}
{#if problem}
	<StatusSegment tone="destructive"><span role="alert">{problem}</span></StatusSegment>
{/if}
