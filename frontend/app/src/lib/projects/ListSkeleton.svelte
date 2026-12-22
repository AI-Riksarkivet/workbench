<script lang="ts">
	// A list of items being read: rows the shape of the ones to come, and the words for a screen reader.
	import { cardVariants } from '@ui-kit/core/card';
	import { Skeleton } from '@ui-kit/core/skeleton';

	let { said, rows = 6 }: { said: string; rows?: number } = $props();
</script>

<p class="sr-only" role="status">{said}</p>
<ul
	class={cardVariants({ class: 'divide-border flex flex-col divide-y overflow-hidden' })}
	aria-hidden="true"
>
	{#each { length: rows }, i (i)}
		<li class="flex items-center gap-3 px-3 py-2">
			<Skeleton class="size-10 rounded-xs" />
			<Skeleton class={['h-4', i % 3 === 0 ? 'w-72' : i % 3 === 1 ? 'w-56' : 'w-64'].join(' ')} />
			<Skeleton class="ml-auto h-3 w-24" />
			<Skeleton class="h-3 w-20" />
		</li>
	{/each}
</ul>
