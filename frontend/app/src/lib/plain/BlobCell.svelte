<script lang="ts">
	/**
	 * A blob cell in a table: a mark and its size, and, where the bytes turn out to be a picture small enough to load
	 * for a row's height, the picture itself, through the viewer's signed media link for exactly that cell
	 * (`#lib/api/media-links.svelte.ts`, which asks for a page's links in one batch). What a blob is no page says
	 * (`viewer.services.plain_rows`), so the browser is asked: a cell it cannot draw keeps its mark, and `onrefused` lets
	 * the table stop asking for the rest of that column.
	 */
	import { File, Image } from '@lucide/svelte';
	import type { MediaItem } from '#lib/api/media-links.svelte.ts';
	import { mediaLinks } from '#lib/api/media.api.ts';

	let {
		dataset,
		item,
		size,
		text,
		draw,
		onrefused,
	}: {
		dataset: string;
		/** The cell, as a signed link names it. */
		item: MediaItem;
		/** The blob's bytes, null where the answer does not say. */
		size: number | null;
		/** The size in words. */
		text: string;
		/** Whether the column's cells are worth asking for. */
		draw: boolean;
		onrefused: () => void;
	} = $props();

	/** The largest blob loaded for a row's height: a page of fifty is then 12 MB at the most. */
	const MOST_BYTES = 256 * 1024;

	let drawn = $state(false);
	const url = $derived(
		draw && size !== null && size > 0 && size <= MOST_BYTES
			? (mediaLinks.link(dataset, item)?.url ?? null)
			: null,
	);
</script>

<span class="text-muted-foreground flex h-6 items-center gap-2 tabular-nums">
	<span
		class="bg-muted relative inline-flex h-6 w-9 shrink-0 items-center justify-center overflow-hidden rounded-xs"
	>
		{#if !drawn}
			{#if draw}<Image class="size-3.5" aria-hidden="true" />{:else}<File
					class="size-3.5"
					aria-hidden="true"
				/>{/if}
		{/if}
		{#if url}
			<img
				src={url}
				alt=""
				loading="lazy"
				decoding="async"
				class={['absolute inset-0 size-full object-cover', !drawn && 'opacity-0']}
				onload={() => (drawn = true)}
				onerror={onrefused}
			/>
		{/if}
	</span>
	{text}
</span>
