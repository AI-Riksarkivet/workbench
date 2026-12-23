<script lang="ts">
	/**
	 * What can be done to the node a graph's detail is of, as buttons: the acts the canvas offers by gesture, reached here
	 * by Tab from the search alone, with no canvas at all.
	 */
	import { Focus, Maximize2, Minimize2, Route } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import type { GraphSteps } from './graph-steps.svelte.ts';

	let { steps, id }: { steps: GraphSteps; id: string } = $props();

	const name = $derived(steps.nameOf(id));
	const expanded = $derived(steps.expansionOf(id) !== null);
	const alone = $derived(steps.only === id);
</script>

{#if steps.has(id)}
	<div class="mt-1 -ml-2 flex flex-wrap" role="group" aria-label="Acts on {name}">
		<Button
			variant="ghost"
			size="xs"
			class="aria-expanded:bg-transparent aria-expanded:hover:bg-muted"
			aria-expanded={expanded}
			disabled={steps.growing.has(id)}
			onclick={() => void steps.toggle(id)}
			>{#if expanded}<Minimize2 /> Collapse{:else}<Maximize2 /> Expand{/if}</Button
		>
		<Button
			variant="ghost"
			size="xs"
			aria-pressed={alone}
			onclick={() => steps.narrow(alone ? null : id)}><Focus /> Neighbours only</Button
		>
		<Button variant="ghost" size="xs" onclick={() => steps.startPath(id)}
			><Route /> Paths from here…</Button
		>
	</div>
{/if}
