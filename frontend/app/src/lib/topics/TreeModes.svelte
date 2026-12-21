<script lang="ts">
	/**
	 * How a topic treemap is laid out, as its panel's View: Flat, Nested or Flow, each naming itself; where the line is
	 * narrow they are their icons, the word the accessible name and the tooltip, and then they fold into More (the
	 * panel's `FitItem` around them). Showing the noise is in More, `NoiseToggle`.
	 */
	import { LayoutDashboard, Square, Workflow } from '@lucide/svelte';
	import { Button } from '@ui-kit/core';
	import FitTip from '#lib/dock/FitTip.svelte';

	let { view = $bindable() }: { view: 'drill' | 'nested' | 'flow' } = $props();

	const VIEW_TABS = [
		{
			value: 'drill',
			label: 'Flat',
			title: 'Flat: one level at a time, click to zoom in',
			Icon: Square,
		},
		{
			value: 'nested',
			label: 'Nested',
			title: 'Nested: all levels at once',
			Icon: LayoutDashboard,
		},
		{
			value: 'flow',
			label: 'Flow',
			title: 'Flow: a Sankey, each ribbon as wide as its count',
			Icon: Workflow,
		},
	] as const;
</script>

<div class="flex items-center gap-0.5" role="group" aria-label="Tree layout">
	{#each VIEW_TABS as tab (tab.value)}
		<FitTip tip={tab.title}>
			{#snippet control(props)}
				<Button
					{...props}
					variant={view === tab.value ? 'secondary' : 'ghost'}
					size="xs"
					class={view === tab.value ? '' : 'text-muted-foreground'}
					aria-pressed={view === tab.value}
					aria-label={tab.label}
					onclick={() => (view = tab.value)}
				>
					<tab.Icon /><span data-fit-word>{tab.label}</span>
				</Button>
			{/snippet}
		</FitTip>
	{/each}
</div>
