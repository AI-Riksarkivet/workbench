<script lang="ts">
	/**
	 * The status bar's word on the dataset's description (`#lib/dock/status.ts`): described, and by what (the deployment,
	 * its pipeline, a person), or a plain table, and why. Its detail says more: a plain table is shown so because nothing
	 * describes it, or its description could not be used; one a person described says who did and when. Whether the
	 * reader may set it is the annotator's answer (`GET /descriptors/{dataset}`, its write check run as a save would run
	 * it): one who may describe a plain table is offered the act in the bar itself, "Describe", or "Describe again" where
	 * its description could not be used (a person's naming a table that no longer exists, said so, with "Clear" in the
	 * detail); a person's description is edited or cleared from the detail. One who may not gets no act, and the detail
	 * leads with why, in the words a refused save would answer; its setter may always clear their own. A dataset its
	 * pipeline or the deployment describes is only read here. A change that landed and could not be read again is said
	 * in the bar itself. Drawn by the shell from the facts the page handed over (`#lib/shell/shown.svelte.ts`).
	 */
	import { Button } from '@ui-kit/core/button';
	import StatusSegment from '#lib/shell/status-segment.svelte';
	import { formatDateTime } from '#lib/dates.ts';
	import type { DatasetFacts } from '#lib/api/datasets.api.ts';
	import { clearDescriptor, descriptorStanding } from '#lib/api/descriptors.api.ts';
	import { failureText } from '#lib/failure.ts';
	import { describedAs } from '#lib/dock/status.ts';
	import { describing, personal } from './describe.svelte.ts';

	let { facts }: { facts: DatasetFacts } = $props();

	const asked = $derived(!facts.stamped || facts.declared_by === 'person');
	const read = $derived(asked && personal(facts.declared_by) ? descriptorStanding(facts.id) : null);
	const standing = $derived(read?.current ?? null);
	const record = $derived(standing?.record ?? null);
	const said = $derived(describedAs(facts, record?.dead ?? false));
	/** The act the bar offers who may describe a plain table: to describe it, or again where its description could not
	 *  be used. A described dataset's acts are in its detail. */
	const describeAct = $derived(
		!facts.stamped && standing?.may_set
			? record?.dead || facts.problem
				? 'Describe again'
				: 'Describe'
			: null,
	);
	let clearing = $state(false);
	let refusal = $state<string | null>(null);

	async function clear(): Promise<void> {
		if (
			!confirm(
				`Clear the description of ${facts.id}? It is then shown as a plain table to everyone who reads it, and its rows cannot be sent to a project until it is described again.`,
			)
		)
			return;
		clearing = true;
		refusal = null;
		const result = await clearDescriptor({ dataset: facts.id });
		if (!result.ok) {
			clearing = false;
			refusal = result.detail;
			// A 409 is a change made meanwhile: what is shown is read again.
			if (result.status === 409) void read?.refresh();
			return;
		}
		await describing.changed(facts.id);
		clearing = false;
	}

	const when = formatDateTime;
	const problem = $derived(describing.problem(facts.id));
</script>

{#snippet act(close: () => void)}
	{#if read?.error && !standing}
		<p class="text-destructive" role="alert" data-testid="describe-refusal">
			Whether you may describe it could not be read: {failureText(read.error)}
		</p>
	{:else if !standing}
		<p>Reading whether you may describe it…</p>
	{:else if standing.may_set ? record?.dead || facts.stamped : standing.may_clear}
		<div class="flex gap-2">
			{#if facts.stamped && standing.may_set}
				<Button
					size="xs"
					variant="outline"
					onclick={() => {
						close();
						describing.open = facts.id;
					}}>Edit description</Button
				>
			{/if}
			<Button size="xs" variant="ghost" disabled={clearing} onclick={() => void clear()}
				>{clearing ? 'Clearing…' : record?.dead ? 'Clear' : 'Clear description'}</Button
			>
		</div>
	{/if}
	{#if refusal}
		<p class="text-destructive" role="alert">{refusal}</p>
	{/if}
{/snippet}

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
				describe it again, or clear it.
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
	{#if asked}
		{@render act(close)}
	{/if}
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
			variant="outline"
			class="mr-2"
			onclick={() => {
				describing.open = facts.id;
			}}>{describeAct}</Button
		>
	{/if}
</div>
{#if problem}
	<StatusSegment tone="destructive"><span role="alert">{problem}</span></StatusSegment>
{/if}
