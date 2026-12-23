<script lang="ts">
	/**
	 * A query that was kept, in one of the Query panel's lists (`./PastQueries.svelte`, `./SavedQueries.svelte`): pressed, it is
	 * put in the editor with the values it was asked with; its buttons run it as well, or take it out of the list.
	 */
	import type { Snippet } from 'svelte';
	import { Play, X } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import type { Asked } from '#lib/api/query.api.ts';

	let {
		asked,
		name,
		more = '',
		refusal = null,
		about,
		ontake,
		onrun,
		ondrop,
	}: {
		asked: Asked;
		/** What it was saved as; one that was only run has none. */
		name?: string;
		/** What its tooltip says under its whole text. */
		more?: string;
		/** Why it cannot be asked here; null where it can. */
		refusal?: string | null;
		/** What is said under it. */
		about?: Snippet;
		ontake: () => void;
		onrun: () => void;
		/** Take it out of the list; absent where the reader may not. */
		ondrop?: () => void;
	} = $props();

	const line = $derived(asked.text.replace(/\s+/g, ' ').trim());
	const values = $derived(
		Object.entries(asked.parameters)
			.map(([of, { value }]) => `$${of} = ${value}`)
			.join(' · '),
	);
</script>

<li class="hover:bg-accent flex items-center gap-0.5 rounded-sm pr-1">
	<button
		type="button"
		class="focus-visible:ring-ring min-w-0 flex-1 rounded-sm px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset"
		title={[asked.text, more].filter(Boolean).join('\n\n')}
		disabled={refusal !== null}
		onclick={ontake}
	>
		{#if name !== undefined}
			<span class="text-foreground block truncate text-sm">{name}</span>
		{/if}
		<span
			class={[
				'font-mono leading-relaxed break-words',
				name === undefined ? 'text-foreground line-clamp-2' : 'text-muted-foreground line-clamp-1',
			]}>{line}</span
		>
		{#if values !== ''}
			<span class="text-muted-foreground block truncate font-mono">{values}</span>
		{/if}
		{#if refusal !== null}
			<span class="text-muted-foreground block">It cannot be asked here: {refusal}.</span>
		{/if}
		{@render about?.()}
	</button>
	{#if refusal === null}
		<Button
			variant="ghost"
			size="icon-xs"
			aria-label={name === undefined ? `Run again: ${line.slice(0, 60)}` : `Run ${name}`}
			title={name === undefined ? 'Run it again' : 'Run it'}
			onclick={onrun}
		>
			<Play />
		</Button>
	{/if}
	{#if ondrop}
		<Button
			variant="ghost"
			size="icon-xs"
			aria-label="Take out {name}"
			title="Take it out of the view"
			onclick={ondrop}
		>
			<X />
		</Button>
	{/if}
</li>
