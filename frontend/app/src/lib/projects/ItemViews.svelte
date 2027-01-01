<script lang="ts">
	// What of a project's items is shown, and how: the one line over them. Each view says how many items it holds, and one
	// the reader can do nothing in is not offered (`item-views.ts`).
	import { LayoutGrid, Rows3 } from '@lucide/svelte';
	import * as ToggleGroup from '@ui-kit/core/toggle-group';

	import { ITEM_VIEWS, type ItemView } from './item-views.ts';
	import type { QueueView } from './queue-view.ts';

	let {
		offered,
		view,
		counts,
		as,
		onview,
		onas,
	}: {
		offered: readonly ItemView[];
		view: ItemView;
		/** How many items each view holds; absent until it is counted. */
		counts: Partial<Record<ItemView, number>>;
		/** How the view is shown; null where it is shown one way. */
		as: QueueView | null;
		onview: (view: ItemView) => void;
		onas: (as: QueueView) => void;
	} = $props();

	const views = $derived(ITEM_VIEWS.filter(({ id }) => offered.includes(id) || id === view));
</script>

<div class="flex flex-wrap items-center gap-2" data-testid="item-views">
	<ToggleGroup.Root
		label="Which items"
		value={view}
		onValueChange={(id) => {
			const next = views.find((v) => v.id === id);
			if (next) onview(next.id);
		}}
	>
		{#each views as { id, title } (id)}
			<ToggleGroup.Item value={id}>
				{title}
				{#if counts[id] !== undefined}
					<span class="text-muted-foreground text-xs tabular-nums"
						>{counts[id].toLocaleString()}</span
					>
				{/if}
			</ToggleGroup.Item>
		{/each}
	</ToggleGroup.Root>
	{#if as !== null}
		<ToggleGroup.Root
			class="ml-auto"
			label="Show as"
			value={as}
			onValueChange={(id) => onas(id === 'grid' ? 'grid' : 'list')}
		>
			<ToggleGroup.Item value="list" aria-label="List" title="List"><Rows3 /></ToggleGroup.Item>
			<ToggleGroup.Item value="grid" aria-label="Pictures" title="Pictures"
				><LayoutGrid /></ToggleGroup.Item
			>
		</ToggleGroup.Root>
	{/if}
</div>
