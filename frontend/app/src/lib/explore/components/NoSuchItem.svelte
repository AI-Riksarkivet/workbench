<script lang="ts">
	/** What the inspector says of an item the dataset does not have: a link named it (`#lib/explore/item-row.ts`). */
	import * as Empty from '@ui-kit/core/empty';
	import { SearchX } from '@lucide/svelte';

	let {
		named,
		title = 'No such item',
		where = 'This dataset',
	}: {
		/** What the link names it by: its key's values. */
		named: readonly string[];
		title?: string;
		/** What does not have it. */
		where?: string;
	} = $props();
</script>

<Empty.Root size="sm" class="h-full">
	<Empty.Header>
		<Empty.Media variant="icon"><SearchX /></Empty.Media>
		<Empty.Title role="alert">{title}</Empty.Title>
		<Empty.Description class="[overflow-wrap:anywhere]">
			{where} has nothing named “{named.join(', ')}”. The link may be mistyped, or the item may have
			been removed.
		</Empty.Description>
	</Empty.Header>
</Empty.Root>
