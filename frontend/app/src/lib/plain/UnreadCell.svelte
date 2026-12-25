<script lang="ts">
	/** A cell its page did not read (a vector, bytes, a value too large to list), which may be anything, a null among them. */
	import type { ColumnView } from '#lib/api/datasets.api.ts';
	import { unreadWhy } from './cells.ts';

	let {
		column,
		opens = true,
	}: {
		column: Pick<ColumnView, 'name' | 'kind'>;
		/** Whether its row can be opened, which shows what a list does not. */
		opens?: boolean;
	} = $props();
	const why = $derived(unreadWhy(column, opens));
</script>

<span class="text-muted-foreground/70" title={why}
	><span aria-hidden="true">…</span><span class="sr-only">{why}</span></span
>
