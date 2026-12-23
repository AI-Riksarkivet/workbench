<script lang="ts">
	/**
	 * What is said beside a graph drawn (a node's detail, the paths found): at its side where the panel is wide, under it
	 * where it is narrow. It takes what the graph leaves it of the panel and scrolls, and never lends its own size: a long
	 * list would make the canvas taller than the panel, its legend and controls below the fold.
	 */
	import { X } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import type { Snippet } from 'svelte';

	let {
		title,
		facts = [],
		behind = false,
		closes = title,
		onclose,
		children,
	}: {
		title: string;
		/** What it is, in a word or two each. */
		facts?: readonly string[];
		/** Whether another is being read in its place. */
		behind?: boolean;
		/** What its button closes. */
		closes?: string;
		onclose: () => void;
		children: Snippet;
	} = $props();

	const id = $props.id();
</script>

<aside
	aria-labelledby="{id}-title"
	aria-busy={behind}
	class={[
		'border-border bg-card max-h-[45%] min-h-24 w-full overflow-auto border-t p-3 @2xl:max-h-none @2xl:w-80 @2xl:shrink-0 @2xl:[contain:size] @2xl:border-t-0 @2xl:border-l',
		behind && 'opacity-60',
	]}
>
	<div class="flex items-start justify-between gap-2">
		<h2 id="{id}-title" class="text-foreground text-sm font-medium break-words">{title}</h2>
		<Button
			variant="ghost"
			size="icon-xs"
			aria-label="Close {closes}"
			title="Close"
			onclick={onclose}><X /></Button
		>
	</div>
	{#if facts.length > 0}<p class="text-muted-foreground text-xs">{facts.join(' · ')}</p>{/if}
	{@render children()}
</aside>
