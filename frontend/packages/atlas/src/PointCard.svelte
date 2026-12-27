<script lang="ts">
	/**
	 * The card beside the point under the pointer: what it is called, the group it lies in, in the group's colour where that is
	 * what the map is coloured by, and its value in every other channel. An app that knows more of a point gives its picture (`picture`) and its own words
	 * in place of the key (`words`).
	 */
	import type { Snippet } from 'svelte';
	import PointerCard from '@workbench/gpu/PointerCard.svelte';
	import type { Hovered } from './AtlasMap.svelte';
	import { pointFacts } from './point-facts.ts';

	let {
		hovered,
		title,
		picture,
		words,
	}: {
		hovered: Hovered;
		/** What the point is called, where the words say it: a channel that says the same is left out. */
		title?: string;
		picture?: Snippet;
		words?: Snippet;
	} = $props();

	const facts = $derived(
		hovered.index === null ? null : pointFacts(hovered.points, hovered.index, hovered),
	);
	// The title is often one of the channels (a volume's name), and so is the group's name: each is said once.
	const others = $derived(
		(facts?.channels ?? []).filter(
			({ value }) => !(facts?.group ?? '').startsWith(value) && !(title ?? '').startsWith(value),
		),
	);
</script>

{#if facts !== null && hovered.index !== null}
	<PointerCard x={hovered.at.x} y={hovered.at.y} within={hovered.within} data-testid="atlas-card">
		{@render picture?.()}
		<div class="flex flex-col gap-1.5 p-2.5">
			{#if words}{@render words()}{:else}
				<p class="truncate text-sm">{hovered.points.identity(hovered.index)?.join(' · ')}</p>
			{/if}
			{#if facts.group !== null}
				<p class="flex items-center gap-1.5">
					{#if hovered.rgb && facts.coloured}
						<span
							class="size-2 shrink-0 rounded-full"
							style:background="rgb({hovered.rgb.join(' ')})"
						></span>
					{/if}
					<span class="truncate">{facts.group}</span>
				</p>
			{/if}
			{#each others as { name, value } (name)}
				<p class="flex gap-1.5">
					<span class="text-muted-foreground shrink-0">{name}</span>
					<span class="truncate">{value}</span>
				</p>
			{/each}
			{#if hovered.standsFor > 1}
				<p class="text-muted-foreground">
					This picture stands for {hovered.standsFor.toLocaleString()} points; zoom in to separate them.
				</p>
			{/if}
		</div>
	</PointerCard>
{/if}
