<script lang="ts">
	/**
	 * The status bar's word on the dataset's description (`#lib/dock/status.ts`): described, and by what (the deployment,
	 * a person, its pipeline), or a plain table, and why. Its detail says more, and opens the description beside the tables
	 * it describes, in the Schema panel, where it is read, set and cleared (`DescriptionPane.svelte`). Whether the reader
	 * may set it is the annotator's answer (`GET /descriptors/{dataset}`, its write check run as a save would run it): one
	 * who may describe a plain table is offered the act in the bar itself, "Describe", or "Describe again" where its
	 * description could not be used; one who may not is told why, in the words a refused save would answer. A change that
	 * landed and could not be read again is said in the bar itself. Drawn by the shell from the facts the page handed over
	 * (`#lib/shell/shown.svelte.ts`).
	 */
	import { Button } from '@ui-kit/core/button';
	import StatusSegment from '#lib/shell/status-segment.svelte';
	import { formatDateTime } from '#lib/dates.ts';
	import type { DatasetFacts } from '#lib/api/datasets.api.ts';
	import { descriptorStanding } from '#lib/api/descriptors.api.ts';
	import { failureText } from '#lib/failure.ts';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import { describedAs } from '#lib/dock/status.ts';
	import { describing } from './describe.svelte.ts';

	let { facts }: { facts: DatasetFacts } = $props();

	/** By its id alone: the bar is handed its facts anew whenever a check for newer versions answers, and the annotator opens
	 *  the dataset and asks the lakehouse each time it is asked. */
	const id = $derived(facts.id);
	const read = $derived(descriptorStanding(id));
	const standing = $derived(read.current ?? null);
	const record = $derived(standing?.record ?? null);
	const said = $derived(describedAs(facts, record?.dead ?? false));
	/** The act the bar offers who may describe a plain table: to describe it, or again where its description could not
	 *  be used. A described dataset's acts are in its detail. */
	const describeAct = $derived(
		!facts.stamped && standing?.may_set && !describing.isEditing(facts.id)
			? record?.dead || facts.problem
				? 'Describe again'
				: 'Describe'
			: null,
	);
	const when = formatDateTime;
	const problem = $derived(describing.problem(facts.id));
</script>

{#snippet detail(close: () => void)}
	{#if standing && !standing.may_set}
		<p class="text-foreground">
			You may not describe it: <span data-testid="describe-refusal">{standing.refusal}</span>
		</p>
	{/if}
	{#if !facts.stamped}
		<p class="text-foreground">Shown as a table.</p>
		{#if record?.dead}
			<p>
				The description {record.set_by} set names a table that no longer exists, so it applies to nobody:
				describe it again, or clear it in the Schema panel.
			</p>
		{:else if facts.problem}
			<p>Its description could not be used: {facts.problem}.</p>
		{:else}
			<p>
				Nothing describes which of its columns hold media and which rows are its items, so it is
				read from its schema alone and its rows cannot be sent to a project.
			</p>
		{/if}
	{:else if facts.declared_by === 'person'}
		{#if record}
			<p>Described by {record.set_by}, {when(record.set_at)}.</p>
		{:else}
			<p>Described by a person who may write its tables.</p>
		{/if}
	{:else if facts.declared_by === 'stamp'}
		<p>Described by the pipeline that wrote its tables, in the description it stamped on them.</p>
	{:else}
		<p>Described by the deployment's own description of it, which nobody can change here.</p>
	{/if}
	{#if read.error && !standing}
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

<div class="flex h-full min-w-0 shrink-0 items-center">
	<StatusSegment
		tone={said.plain ? 'neutral' : 'accent'}
		{detail}
		detailLabel="Description"
		label={said.text}>{said.text}</StatusSegment
	>
	{#if describeAct}
		<Button
			size="xs"
			variant="secondary"
			class="mr-2"
			onclick={() => {
				describing.edit(facts.id);
			}}>{describeAct}</Button
		>
	{/if}
</div>
{#if problem}
	<StatusSegment tone="destructive"><span role="alert">{problem}</span></StatusSegment>
{/if}
