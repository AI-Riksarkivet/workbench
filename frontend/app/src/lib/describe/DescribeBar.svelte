<script lang="ts">
	/**
	 * What the dataset page says of the dataset's description, above its dock: a plain table is shown so because nothing
	 * describes it, and one a person described says who did and when. Whether the reader may set it is the annotator's
	 * answer (`GET /descriptors/{dataset}`, its write check run as a save would run it): one who may is offered
	 * "Describe this dataset", or "Edit description" and "Clear description"; one who may not reads why, in the words a
	 * refused save would answer, and is offered no form. A description naming a table that no longer exists is said so to
	 * who may clear it, with "Describe again" and "Clear"; its setter may always clear their own. A dataset its pipeline
	 * or the deployment describes shows nothing here: its description is reached from the sidebar, read-only.
	 */
	import { Button } from '@riksarkivet/ui/button';
	import type { DatasetFacts } from '#lib/api/datasets.api.ts';
	import { clearDescriptor, descriptorStanding } from '#lib/api/descriptors.api.ts';
	import { failureText } from '#lib/failure.ts';
	import { describing, personal } from './describe.svelte.ts';

	let { facts }: { facts: DatasetFacts } = $props();

	const shown = $derived(!facts.stamped || facts.declared_by === 'person');
	const read = $derived(shown && personal(facts.declared_by) ? descriptorStanding(facts.id) : null);
	const standing = $derived(read?.current ?? null);
	const record = $derived(standing?.record ?? null);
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

	const when = (iso: string): string =>
		new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
</script>

{#snippet act()}
	{#if read?.error && !standing}
		<span class="text-destructive" role="alert" data-testid="describe-refusal"
			>Whether you may describe it could not be read: {failureText(read.error)}</span
		>
	{:else if !standing}
		<span role="status">Reading whether you may describe it…</span>
	{:else if !standing.may_set && standing.may_clear}
		<span class="flex shrink-0 items-center gap-2">
			<span data-testid="describe-refusal">{standing.refusal}</span>
			<Button size="xs" variant="ghost" disabled={clearing} onclick={() => void clear()}
				>{clearing ? 'Clearing…' : 'Clear description'}</Button
			>
		</span>
	{:else if !standing.may_set}
		<span data-testid="describe-refusal">{standing.refusal}</span>
	{:else if record?.dead}
		<span class="flex shrink-0 gap-2">
			<Button size="xs" onclick={() => (describing.open = facts.id)}>Describe again</Button>
			<Button size="xs" variant="ghost" disabled={clearing} onclick={() => void clear()}
				>{clearing ? 'Clearing…' : 'Clear'}</Button
			>
		</span>
	{:else if facts.stamped}
		<span class="flex shrink-0 gap-2">
			<Button size="xs" variant="outline" onclick={() => (describing.open = facts.id)}
				>Edit description</Button
			>
			<Button size="xs" variant="ghost" disabled={clearing} onclick={() => void clear()}
				>{clearing ? 'Clearing…' : 'Clear description'}</Button
			>
		</span>
	{:else}
		<Button size="xs" class="shrink-0" onclick={() => (describing.open = facts.id)}
			>Describe this dataset</Button
		>
	{/if}
{/snippet}

{#if shown}
	<div class="bar" data-testid="describe-bar">
		<p>
			{#if !facts.stamped}
				<strong class="text-foreground font-medium">Shown as a table.</strong>
				{#if record?.dead}
					The description {record.set_by} set names a table that no longer exists, so it applies to nobody:
					describe it again, or clear it.
				{:else if facts.problem}
					Its description could not be used: {facts.problem}.
				{:else}
					Nothing describes which of its columns hold media and which rows are its items, so it is
					read from its schema alone and its rows cannot be sent to a project.
				{/if}
			{:else if record}
				Described by {record.set_by}, {when(record.set_at)}.
			{:else}
				Described by a person who may write its tables.
			{/if}
		</p>
		{@render act()}
	</div>
{/if}
{#if refusal ?? describing.problem(facts.id)}
	<p class="bar problem" role="alert">{refusal ?? describing.problem(facts.id)}</p>
{/if}

<style>
	.bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		margin: 0;
		padding: 0.375rem 0.75rem;
		border-bottom: 1px solid var(--border);
		color: var(--muted-foreground);
		font-size: 0.75rem;
	}
	.bar p {
		margin: 0;
	}
	.problem {
		color: var(--destructive);
	}
</style>
