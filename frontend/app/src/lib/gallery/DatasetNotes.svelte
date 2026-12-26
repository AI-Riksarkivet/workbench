<script lang="ts">
	// What is wrong with a dataset, behind one small mark: its description that no longer applies, tables of it that could
	// not be opened. The words open from the mark, on a hover or a press, and with a description that no longer applies the
	// way to set it right: the annotator says whether this reader may describe the dataset (asked once the words are
	// open, never for the list), and one who may goes to the dataset's page with its description open to be set again.
	import { TriangleAlert } from '@lucide/svelte';
	import { goto } from '$app/navigation';
	import { Button } from '@ui-kit/core/button';
	import * as Popover from '@ui-kit/core/popover';
	import { Skeleton } from '@ui-kit/core/skeleton';
	import { descriptorStanding } from '#lib/api/descriptors.api.ts';
	import { describing } from '#lib/describe/describe.svelte.ts';
	import { failureText } from '#lib/failure.ts';
	import { asSentence } from '#lib/words.ts';
	import type { Facts } from './gallery.ts';

	let {
		id,
		name,
		href,
		facts,
		class: className = '',
	}: {
		id: string;
		name: string;
		href: string;
		facts: Facts;
		class?: string;
	} = $props();

	let open = $state(false);
	const standing = $derived(open && facts.problem ? descriptorStanding(id) : null);

	function describe(): void {
		open = false;
		// The dataset's page opens on the Schema panel's editor, given the whole dock as the bar's Describe gives it.
		describing.edit(id);
		const to = new URL(href, location.href);
		to.searchParams.set('panel', 'schema');
		to.searchParams.set('max', 'schema');
		// oxlint-disable-next-line svelte/no-navigation-without-resolve -- the page resolves it (`href`)
		void goto(to);
	}
</script>

<Popover.Root bind:open>
	<Popover.Trigger openOnHover openDelay={250} closeDelay={150}>
		{#snippet child({ props })}
			<Button
				{...props}
				variant="ghost"
				size="icon-xs"
				class={['text-warning hover:text-warning', className].join(' ')}
				aria-label="What is wrong with {name}"
				data-testid="dataset-notes"
			>
				<TriangleAlert class="size-3.5" />
			</Button>
		{/snippet}
	</Popover.Trigger>
	<Popover.Content
		class="flex w-80 flex-col gap-2 p-3 text-sm"
		aria-label="What is wrong with {name}"
	>
		{#if facts.problem}
			<p>Shown as a table: {facts.problem}.</p>
			{#if standing?.current?.may_set}
				<Button size="sm" variant="secondary" class="self-start" onclick={describe}
					>Describe it again</Button
				>
			{:else if standing?.current}
				<p class="text-muted-foreground text-xs">
					{asSentence(standing.current.refusal ?? '')}
				</p>
			{:else if standing?.error}
				<p class="text-muted-foreground text-xs">
					Whether you may describe it could not be read: {failureText(standing.error)}
				</p>
			{:else}
				<Skeleton class="h-7 w-32" />
			{/if}
		{/if}
		{#each Object.entries(facts.unreadable) as [table, reason] (table)}
			<p><span class="font-mono text-xs">{table}</span> could not be opened: {reason}.</p>
		{/each}
	</Popover.Content>
</Popover.Root>
