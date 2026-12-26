<script lang="ts">
	/** Opens the statistics of a docked map's selection under it: one of the filters of the map's toolbar. */
	import { ChartColumn } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import FitItem from '#lib/dock/FitItem.svelte';

	let { open = $bindable() }: { open: boolean } = $props();
</script>

<FitItem id="atlas-statistics" steps="icon:2">
	<Button
		variant={open ? 'secondary' : 'ghost'}
		size="xs"
		aria-label="Statistics"
		aria-pressed={open}
		onclick={() => (open = !open)}><ChartColumn /><span data-fit-word>Statistics</span></Button
	>
</FitItem>
