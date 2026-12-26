<script lang="ts" module>
	/** What a maximized map's pane shows of the selection. */
	export type Shows = 'items' | 'statistics';
</script>

<script lang="ts">
	import * as ToggleGroup from '@ui-kit/core/toggle-group';

	let {
		shows = $bindable(),
		items,
	}: { shows: Shows; /** What the items are called. */ items: string } = $props();
</script>

<ToggleGroup.Root
	label="Show {items.toLowerCase()} or statistics"
	size="sm"
	bind:value={() => shows, (next) => (shows = next as Shows)}
>
	<ToggleGroup.Item value="items" class="text-xs">{items}</ToggleGroup.Item>
	<ToggleGroup.Item value="statistics" class="text-xs">Statistics</ToggleGroup.Item>
</ToggleGroup.Root>
