<script lang="ts">
	/**
	 * What narrows a panel, as a chip in its toolbar's Filters group: its words, and a remove button named for what it
	 * clears. The same chip as the search's own filters (`#lib/explore/filter-pills.ts`), so a topic, a
	 * map selection or a node reads as one more filter. `title` is the whole of it where the words are cut. A filter that
	 * can be changed (`onedit`) has its words as the button that opens it; one that applies to nothing any more (`gone`)
	 * is struck through.
	 */
	import { X } from '@lucide/svelte';
	import { Button } from '@ui-kit/core';
	import { chipVariants } from '@ui-kit/core/chip';

	let {
		label,
		title,
		clear,
		onclear,
		onedit,
		gone = false,
	}: {
		label: string;
		title?: string;
		/** The remove button's name: what it clears. */
		clear: string;
		onclear: () => void;
		onedit?: () => void;
		gone?: boolean;
	} = $props();
</script>

<!-- The design system's chip, not a badge: the words are a search's or a selection's, shown as written, never in
     capitals. -->
<span
	class={[
		chipVariants({ tone: 'neutral' }),
		'inline-flex h-5 max-w-64 min-w-0 shrink items-center gap-1 py-0.5 pr-0.5 pl-2',
	]}
	title={title ?? label}
>
	{#if onedit}
		<button
			type="button"
			class="hover:text-foreground focus-visible:ring-ring min-w-0 truncate outline-none focus-visible:ring-2"
			aria-label="Change the filter {label}"
			onclick={onedit}>{label}</button
		>
	{:else}
		<span class={['truncate', gone && 'line-through']}>{label}</span>
	{/if}
	<Button
		variant="ghost"
		size="icon-xs"
		class="hover:text-destructive size-4 shrink-0 rounded-full"
		aria-label={clear}
		title={clear}
		onclick={onclear}
	>
		<X />
	</Button>
</span>
