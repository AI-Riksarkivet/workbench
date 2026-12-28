<script lang="ts">
	/**
	 * What narrows a panel, as a chip in its toolbar's Filters group: its words, and a remove button named for what it
	 * clears: a filter, a topic, a map selection and a node all read as one. `title` is the whole of it where the words are
	 * cut. A filter that can be changed (`onedit`) has its words as the button that opens it; one that applies to nothing
	 * any more (`gone`) is struck through; what waits to be asked for has the button that asks (`act`).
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
		act,
		gone = false,
	}: {
		label: string;
		title?: string;
		/** The remove button's name: what it clears. */
		clear: string;
		onclear: (from: HTMLElement) => void;
		onedit?: (() => void) | undefined;
		act?: { label: string; name: string; run: () => void } | undefined;
		gone?: boolean;
	} = $props();
</script>

<!-- The design system's chip, not a badge: the words are a search's or a selection's, shown as written. -->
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
	{#if act}
		<button
			type="button"
			class="text-primary focus-visible:ring-ring shrink-0 outline-none hover:underline focus-visible:ring-2"
			aria-label={act.name}
			onclick={act.run}>{act.label}</button
		>
	{/if}
	<Button
		variant="ghost"
		size="icon-xs"
		class="hover:text-destructive size-4 shrink-0 rounded-full"
		aria-label={clear}
		title={clear}
		onclick={(event) => onclear(event.currentTarget)}
	>
		<X />
	</Button>
</span>
