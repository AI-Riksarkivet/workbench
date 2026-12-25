<script lang="ts">
	/**
	 * A blob cell in a table: a mark and its size, and, where the bytes turn out to be a picture small enough to load
	 * for a row's height, the picture itself, through the viewer's signed media link for exactly that cell
	 * (`#lib/api/media-links.svelte.ts`, which asks for a page's links in one batch). What a blob is no page says
	 * (`viewer.services.plain_rows`), so the browser is asked: a cell it cannot draw keeps its mark, and `onrefused` lets
	 * the table ask for no more of that column's.
	 */
	import { File, Image } from '@lucide/svelte';
	import type { MediaItem } from '#lib/api/media-links.svelte.ts';
	import { mediaLinks } from '#lib/api/media.api.ts';
	import { blobText } from './cells.ts';

	let {
		dataset,
		item,
		size,
		draw,
		onrefused,
	}: {
		dataset: string;
		/** The cell, as a signed link names it. */
		item: MediaItem;
		/** The blob's bytes, null for a file the table only links to, whose size its link tells. */
		size: number | null;
		/** Whether the column's cells are worth asking for: one asked for before keeps its link. */
		draw: boolean;
		onrefused: () => void;
	} = $props();

	/** The largest blob loaded for a row's height: a page of fifty is then 12 MB at the most. */
	const MOST_BYTES = 256 * 1024;

	let drawn = $state(false);
	const small = (bytes: number): boolean => bytes > 0 && bytes <= MOST_BYTES;
	const link = $derived.by(() => {
		if (size !== null && !small(size)) return undefined;
		return draw ? mediaLinks.link(dataset, item) : mediaLinks.held(dataset, item);
	});
	const told = $derived(size ?? (link?.url ? (link.size ?? null) : null));
	const url = $derived(told !== null && small(told) ? (link?.url ?? null) : null);
</script>

<span
	class="text-muted-foreground flex h-6 items-center gap-2 tabular-nums"
	title={link?.url === null ? link.detail : undefined}
>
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
	{blobText(told)}
</span>
