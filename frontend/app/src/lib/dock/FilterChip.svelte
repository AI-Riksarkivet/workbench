<script lang="ts">
	/**
	 * What narrows a panel, as a chip in its toolbar's Filters group: its words, and a remove button named for what it
	 * clears. The same chip as the search's own filters (`#lib/explore/filter-pills.ts`), so a topic, a
	 * map selection or a node reads as one more filter. `title` is the whole of it where the words are cut.
	 */
	import { X } from '@lucide/svelte';
	import { Badge, Button } from '@ui-kit/core';

	let {
		label,
		title,
		clear,
		onclear,
	}: {
		label: string;
		title?: string;
		/** The remove button's name: what it clears. */
		clear: string;
		onclear: () => void;
	} = $props();
</script>

<Badge
	variant="secondary"
	class="max-w-64 min-w-0 shrink gap-1 py-0.5 pr-0.5 pl-2"
	title={title ?? label}
>
	<span class="truncate">{label}</span>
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
</Badge>
