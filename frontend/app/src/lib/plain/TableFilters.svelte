<script lang="ts">
	/** The filters of the plain table in view (`#lib/explore/filters/Filters.svelte`), one set for its Rows and its Atlas
	 *  (`plain.rows.filters`): what one panel changes the other follows. */
	import { columnValues } from '#lib/api/matches.api.ts';
	import type { ColumnView } from '#lib/api/datasets.api.ts';
	import { writtenVersion } from '#lib/api/reading.ts';
	import Filters, { type OtherChip } from '#lib/explore/filters/Filters.svelte';
	import { plain } from './plain.svelte.ts';

	let {
		id,
		columns,
		others = [],
		failed,
	}: {
		id: string;
		/** The table's columns, as a page of its rows answers them; null while none has. */
		columns: readonly ColumnView[] | null;
		others?: readonly OtherChip[];
		failed?: { error: unknown; again: () => void } | null;
	} = $props();

	const { facts, table } = $derived(plain);
	const info = $derived(facts && table ? (facts.tables[table] ?? null) : null);
	let filters = $state<ReturnType<typeof Filters> | null>(null);
	/** Open the form on a new filter of `column`. */
	export const filterBy = (column: string): void => filters?.filterBy(column);
</script>

{#if facts && table && info}
	<Filters
		bind:this={filters}
		{id}
		filters={plain.rows.filters}
		{others}
		{columns}
		held={info.columns.map((c) => c.name)}
		values={(column) =>
			columnValues({ dataset: facts.id, table, version: writtenVersion(info), column })}
		{failed}
		onchange={(next) => plain.filterBy(next)}
	/>
{/if}
