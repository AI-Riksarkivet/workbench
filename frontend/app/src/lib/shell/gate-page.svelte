<script lang="ts">
	/**
	 * A page with nothing of the app around it: the way in, the way out, and what stands there when a page cannot be shown.
	 * The mark, one line of what is happening, and what to do about it. A page that is only on its way somewhere is drawn
	 * after a moment, so a sign-in the issuer answers at once shows no flash of it.
	 */
	import type { Snippet } from 'svelte';
	import { BlockMark } from '@ui-kit/core/block-mark';
	import { Spinner } from '@ui-kit/core/spinner';

	let {
		heading,
		passing = false,
		children,
	}: {
		/** The page's one heading, in words. */
		heading: string;
		/** On its way somewhere else: said with a spinner, and drawn only if it takes a moment. */
		passing?: boolean;
		children?: Snippet;
	} = $props();
</script>

<main class="flex min-h-[80svh] flex-1 items-center justify-center p-6">
	<div
		class={[
			'flex w-full max-w-md flex-col items-start gap-5',
			passing && 'animate-in fade-in-0 fill-mode-both delay-300',
		]}
	>
		<BlockMark size="lg" />
		<h1 class="flex items-center gap-3 text-xl">
			{heading}
			{#if passing}<Spinner class="text-muted-foreground size-4" />{/if}
		</h1>
		{@render children?.()}
	</div>
</main>
