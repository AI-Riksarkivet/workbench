<script lang="ts">
	/**
	 * An image whose `src` is a signed media link: a placeholder while the link is being signed, and when the image
	 * failed to load, which is loaded again a few times behind it (`PictureTries`).
	 */
	import { PictureTries } from '#lib/picture-tries.svelte.ts';
	import { cn } from '#lib/explore/utils.ts';

	type Props = {
		src: string | undefined;
		alt?: string;
		class?: string;
		loading?: 'lazy' | 'eager';
	};
	let { src, alt = '', class: className = '', loading = 'lazy' }: Props = $props();

	const tries = new PictureTries();
</script>

{#if src && tries.shows(src)}
	<img {src} {alt} {loading} class={className} onerror={() => tries.failed(src)} />
{:else}
	<span
		class={cn('bg-muted block', className)}
		role={alt ? 'img' : undefined}
		aria-label={alt || undefined}
	></span>
{/if}
