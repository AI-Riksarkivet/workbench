<script lang="ts">
	/** A shortcut's keys as printed on the keyboard, each way of pressing it apart. */
	import { Kbd } from '@ui-kit/core/kbd';
	import { printed, type Shortcut } from './shortcuts.svelte.ts';

	let { shortcut }: { shortcut: Shortcut } = $props();
</script>

<span class="flex flex-wrap items-center justify-end gap-x-2 gap-y-1">
	{#each printed(shortcut) as caps, i (i)}
		<span class="flex items-center gap-0.5">
			{#if i > 0}<span class="sr-only">or</span>{/if}
			{#each caps as cap, at (at)}
				{#if at > 0}<span class="sr-only">+</span>{/if}<Kbd class="text-foreground">{cap}</Kbd>
			{/each}
		</span>
	{/each}
</span>
