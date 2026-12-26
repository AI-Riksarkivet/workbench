<script lang="ts">
	/**
	 * What can be done to the node a graph's detail is of, as buttons: the acts the canvas offers by gesture, reached here
	 * by Tab, with no canvas at all.
	 */
	import { Focus, Maximize2, Minimize2, Route } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import type { GraphState } from './graph-state.svelte.ts';

	let { graph, id }: { graph: GraphState; id: string } = $props();

	const name = $derived(graph.nameOf(id));
	const expanded = $derived(graph.expansionOf(id) !== null);
	const alone = $derived(graph.only === id);
</script>

{#if graph.has(id)}
	<div class="mt-1 -ml-2 flex flex-wrap" role="group" aria-label="Acts on {name}">
		{#if graph.expands}<Button
				variant="ghost"
				size="xs"
				class="aria-expanded:bg-transparent aria-expanded:hover:bg-muted"
				aria-expanded={expanded}
				disabled={graph.growing.has(id)}
				onclick={() => void graph.toggle(id)}>{#if expanded}<Minimize2 /> Collapse{:else}<Maximize2 /> Expand{/if}</Button
			>{/if}
		<Button
			variant="ghost"
			size="xs"
			aria-pressed={alone}
			onclick={() => graph.narrow(alone ? null : id)}><Focus /> Neighbours only</Button
		>
		{#if graph.findsPaths}<Button variant="ghost" size="xs" onclick={() => graph.startPath(id)}
				><Route /> Paths from here…</Button
			>{/if}
	</div>
{/if}
