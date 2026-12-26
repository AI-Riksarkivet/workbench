<script lang="ts">
	/** Opens the pane of a maximized map's selection again: one of the filters of the map's toolbar. */
	import { ChartColumn, Rows3 } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import FitItem from '#lib/dock/FitItem.svelte';
	import { selectionPane } from './selection-pane.svelte.ts';

	let { id }: { id: string } = $props();
	const rows = $derived(selectionPane.shows === 'items');
	const word = $derived(rows ? 'List rows' : 'Statistics');
</script>

<FitItem {id} steps="icon:2">
	<Button
		variant="ghost"
		size="xs"
		aria-label={word}
		onclick={() => (selectionPane.maximized = true)}
		>{#if rows}<Rows3 />{:else}<ChartColumn />{/if}<span data-fit-word>{word}</span></Button
	>
</FitItem>
