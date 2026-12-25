<script lang="ts">
	/**
	 * A described dataset's table as plain rows, read in the Schema panel itself at the version the schema was read at
	 * (the viewer's rows door, which any table answers): Results lists the items, and no other panel lists the rest.
	 */
	import * as Table from '@ui-kit/core/table';
	import type { PlainPage } from '#lib/api/datasets.api.ts';
	import { cellText, numeric, PAGE_CHARS } from '#lib/plain/cells.ts';
	import UnreadCell from '#lib/plain/UnreadCell.svelte';

	let { page, table }: { page: PlainPage; table: string } = $props();

	const cells = $derived(page.columns.map((column) => page.rows.cells(column.name)));
	const rows = $derived(Array.from(page.rowids, (rowid, at) => ({ rowid, at })));
	const cell = (column: number, row: number): string =>
		cellText(page.columns[column]!, cells[column]!(row), PAGE_CHARS);
</script>

<!-- The element itself and not `Table.Root`, whose own scroll container its heading could not stick through. -->
<table class="w-full text-xs" aria-label="Rows of {table}">
	<Table.Header class="bg-card sticky top-0 z-10">
		<Table.Row class="hover:bg-transparent">
			{#each page.columns as column (column.name)}
				<Table.Head class={['h-8 text-xs', numeric(column.kind) && 'text-right']}
					>{column.name}</Table.Head
				>
			{/each}
		</Table.Row>
	</Table.Header>
	<Table.Body>
		{#each rows as { rowid, at } (rowid)}
			<Table.Row>
				{#each page.columns as column, i (column.name)}
					{@const text = cell(i, at)}
					<Table.Cell
						class={['py-1.5', numeric(column.kind) && 'text-right tabular-nums']}
						title={text || undefined}
						>{#if page.unread.has(column.name)}<UnreadCell {column} opens={false} />{:else}<span
								class="block max-w-80 truncate">{text}</span
							>{/if}</Table.Cell
					>
				{/each}
			</Table.Row>
		{/each}
	</Table.Body>
</table>
