<script lang="ts">
	/**
	 * One page of a query's answer, drawn as every table a panel lists (`#lib/dock/table-look.ts`), each value as the Rows
	 * panel writes it (`cellText`), under its row's place in the answer. Columns are read by their place: an answer may name
	 * two alike.
	 */
	import { cellValue } from '@workbench/explorer-api';
	import type { QueryPage } from '#lib/api/query.api.ts';
	import { CELL, FIRST_CELL, FIRST_HEAD, HEAD_CELL, TABLE } from '#lib/dock/table-look.ts';
	import { cellText, numeric, PAGE_CHARS } from '#lib/plain/cells.ts';
	import { kindIcon } from '#lib/plain/column-icons.ts';

	let { page, stale }: { page: QueryPage; stale: boolean } = $props();

	const vectors = $derived(page.columns.map((_column, i) => page.rows.table.getChildAt(i)));
	/** How much of a cut text its tooltip shows. */
	const TIP_CHARS = 2000;
</script>

<table
	class={[
		TABLE,
		'w-auto min-w-full transition-opacity duration-(--duration-fast)',
		stale && 'opacity-60',
	]}
	aria-label="What the query answered"
	aria-busy={stale}
>
	<thead>
		<tr>
			<th class={[HEAD_CELL, FIRST_HEAD, 'w-0 text-right']}><span class="sr-only">Row</span></th>
			{#each page.columns as column, i (i)}
				{@const Icon = kindIcon(column.kind)}
				<th class={HEAD_CELL} title="{column.name} · {column.arrow_type}">
					<span
						class={[
							'flex items-center gap-1.5',
							numeric(column.kind) && 'flex-row-reverse justify-start',
						]}
					>
						<Icon class="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
						<span class="truncate">{column.name}</span>
					</span>
				</th>
			{/each}
			<!-- Takes what width is left, so an answer of few columns keeps its values beside each other. -->
			<th class={[HEAD_CELL, 'w-full px-0']} aria-hidden="true"></th>
		</tr>
	</thead>
	<tbody>
		{#each { length: page.rows.length }, row}
			<tr class="group/row hover:[&>*]:bg-accent">
				<th
					scope="row"
					class={[CELL, FIRST_CELL, 'text-muted-foreground/80 text-right font-normal tabular-nums']}
					>{(page.offset + row + 1).toLocaleString()}</th
				>
				{#each page.columns as column, i (i)}
					{@const value = cellValue(vectors[i], row)}
					<td
						class={[
							CELL,
							column.kind === 'text' ? 'max-w-[28rem]' : 'max-w-[20rem] whitespace-nowrap',
							numeric(column.kind) && 'text-right tabular-nums',
						]}
					>
						{#if value === null || value === undefined}
							<span class="text-muted-foreground/70 italic">null</span>
						{:else}
							<span
								class={[
									'block truncate',
									(column.kind === 'json' || column.kind === 'other') && 'font-mono text-[11px]',
									['json', 'other', 'vector', 'binary'].includes(column.kind) &&
										'text-muted-foreground',
								]}
								title={column.kind === 'text' || column.kind === 'json'
									? cellText(column, value, TIP_CHARS)
									: undefined}>{cellText(column, value, PAGE_CHARS)}</span
							>
						{/if}
					</td>
				{/each}
				<td class={[CELL, 'px-0']} aria-hidden="true"></td>
			</tr>
		{/each}
	</tbody>
</table>
