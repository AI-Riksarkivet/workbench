<script lang="ts">
	/**
	 * What a list of results looks like before it arrives, in the layout it will arrive in, its `pictures` with it, so that
	 * nothing jumps when it does; `label` says to a screen reader what is being read.
	 */
	import { cardVariants } from '@ui-kit/core/card';
	import { Skeleton } from '@ui-kit/core/skeleton';

	let {
		layout,
		label,
		pictures,
		perRow = 3,
	}: {
		layout: 'list' | 'grid' | 'table';
		label: string;
		pictures: boolean;
		perRow?: number;
	} = $props();
</script>

<p class="sr-only" role="status">{label}</p>
<div aria-hidden="true">
	{#if layout === 'grid'}
		<div class="grid gap-3 p-3" style:grid-template-columns="repeat({perRow}, minmax(0, 1fr))">
			{#each { length: perRow * 3 }, i (i)}
				<div class={cardVariants({ class: 'overflow-hidden' })}>
					{#if pictures}<Skeleton class="aspect-video w-full rounded-none" />{/if}
					<div class="flex flex-col gap-2 p-3">
						<Skeleton class="h-3.5 w-3/5" />
						<Skeleton class="h-3 w-4/5" />
					</div>
				</div>
			{/each}
		</div>
	{:else if layout === 'table'}
		{#each { length: 14 }, i (i)}
			<div class="border-border flex h-10 items-center gap-6 border-b px-3">
				{#if pictures}<Skeleton class="h-6 w-10 shrink-0 rounded-xs" />{/if}
				<Skeleton class="h-3 w-24 shrink-0" />
				<Skeleton class="h-3" style="width:{30 + ((i * 17) % 40)}%" />
			</div>
		{/each}
	{:else}
		{#each { length: 8 }, i (i)}
			<div class="flex gap-3 px-3 py-2.5">
				{#if pictures}<Skeleton class="h-[60px] w-[88px] shrink-0 rounded-sm" />{/if}
				<div class="flex flex-1 flex-col gap-2 pt-1">
					<Skeleton class="h-3.5" style="width:{30 + ((i * 13) % 25)}%" />
					<Skeleton class="h-3" style="width:{60 + ((i * 11) % 30)}%" />
					<Skeleton class="h-3 w-1/4" />
				</div>
			</div>
		{/each}
	{/if}
</div>
