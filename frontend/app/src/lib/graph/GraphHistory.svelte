<script lang="ts">
	/** Undo and redo of the steps made on a graph, in its panel's toolbar; by keys while the graph has the focus
	 *  (`./graph-keys.ts`). */
	import { Redo2, Undo2 } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import FitTip from '#lib/dock/FitTip.svelte';
	import { keyText } from '#lib/shell/shortcuts.svelte.ts';
	import { GRAPH_KEYS } from './graph-keys.ts';
	import type { GraphSteps } from './graph-steps.svelte.ts';

	let { steps }: { steps: GraphSteps } = $props();
</script>

<div class="flex items-center gap-0.5" role="group" aria-label="Steps">
	<FitTip tip="{GRAPH_KEYS.undo.does} ({keyText(GRAPH_KEYS.undo)})">
		{#snippet control(props)}
			<Button
				{...props}
				variant="ghost"
				size="xs"
				aria-label="Undo"
				disabled={!steps.canUndo}
				onclick={() => steps.undo()}><Undo2 /><span data-fit-word>Undo</span></Button
			>
		{/snippet}
	</FitTip>
	<FitTip tip="{GRAPH_KEYS.redo.does} ({keyText(GRAPH_KEYS.redo)})">
		{#snippet control(props)}
			<Button
				{...props}
				variant="ghost"
				size="xs"
				aria-label="Redo"
				disabled={!steps.canRedo}
				onclick={() => steps.redo()}><Redo2 /><span data-fit-word>Redo</span></Button
			>
		{/snippet}
	</FitTip>
</div>
