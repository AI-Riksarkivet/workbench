<script lang="ts">
	/**
	 * A table's version, which opens the table's history (`TableHistory.svelte`) in a popover: how a panel that names a
	 * table (its Schema card) leads to it. The dataset is the page's.
	 */
	import { page } from '$app/state';
	import * as Popover from '@ui-kit/core/popover';
	import type { TableAt } from '#lib/api/reading.ts';
	import type { DatasetFacts } from '#lib/api/datasets.api.ts';
	import TableHistory from './TableHistory.svelte';

	let { table, version }: { table: string; version: number } = $props();

	let open = $state(false);
	const facts = $derived<DatasetFacts | null>(page.data.facts ?? null);
	const reads = $derived<TableAt | null>(facts?.tables[table] ?? null);
</script>

<Popover.Root bind:open>
	<Popover.Trigger
		class="text-muted-foreground hover:text-foreground focus-visible:ring-ring shrink-0 cursor-pointer px-0.5 text-[11px] tabular-nums underline decoration-dotted underline-offset-2 outline-none focus-visible:ring-2"
		aria-label="Version {version} of {table}: its history"
		title="History of {table}">v{version}</Popover.Trigger
	>
	{#if facts}
		<Popover.Content
			align="start"
			aria-label="History of {table}"
			class="text-muted-foreground flex max-h-[min(30rem,70vh)] w-96 flex-col p-0 text-xs"
		>
			<TableHistory dataset={facts.id} {table} {reads} onopen={() => (open = false)} />
		</Popover.Content>
	{/if}
</Popover.Root>
