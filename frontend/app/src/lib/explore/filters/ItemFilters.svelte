<script lang="ts">
	/**
	 * The filters of the described dataset open, in the panel `on` (`./Filters.svelte`): one set for Results, which lists
	 * what meets them, and the Atlas, which lights it (`explore.filters`). A selection listed in place of the search is
	 * the one chip there is, since the filters have no part in it; on the map the words searched for are a chip too.
	 */
	import { activeTable, activeView } from '@workbench/explorer-api/descriptor';
	import { columnValues } from '#lib/api/matches.api.ts';
	import { filterColumns } from '#lib/api/explore.api.ts';
	import { reading } from '#lib/api/reading.ts';
	import { counted } from '#lib/dock/panel-footer.ts';
	import { explore } from '#lib/explore/explore.svelte.ts';
	import Filters, { type OtherChip } from './Filters.svelte';
	import { describedAs, itemColumns, itemsTable } from './item-columns.ts';

	let { on }: { on: 'results' | 'atlas' } = $props();

	const view = activeView();
	const table = itemsTable(view, activeTable());
	const read = $derived(filterColumns(view.id));
	const columns = $derived(
		read.current?.map((c) => ({
			...c,
			described: c.described && table !== null ? describedAs(view, table, c.name) : undefined,
		})) ?? null,
	);

	/** The selection in the filters' place: any that Results lists, and on the map one made elsewhere. */
	const selection = $derived(
		explore.mapSelection !== null && (on === 'results' || explore.mapSelection.of !== 'atlas')
			? explore.mapSelection
			: null,
	);
	const WORD = { atlas: 'Atlas', graph: 'Graph', query: 'Query' };
	const others = $derived.by((): OtherChip[] => {
		if (selection !== null) {
			const { of, points, what } = selection;
			return [
				{
					id: 'selection',
					label: `${WORD[of]}: ${of === 'atlas' ? `${counted(points, 'point')} selected` : what}`,
					clear: of === 'query' ? 'Clear the query’s items' : `Clear the ${of} selection`,
					onclear: () => explore.clearMapSelection(),
				},
			];
		}
		const { q, image } = explore.spec;
		if (on === 'results' || (!q && !image)) return [];
		return [
			{
				id: 'search',
				label: q ? `“${q}”` : 'Picture',
				title: 'What Results searches for',
				clear: 'Clear the search',
				onclear: () => explore.apply({ ...explore.spec, q: '', image: undefined }),
			},
		];
	});

	/** The version the page reads the table at, as its reads name it. */
	const version = (name: string): string | null =>
		reading
			.versions(view.id)
			.find((at) => at.startsWith(`${name}@`))
			?.slice(name.length + 1) ?? null;
</script>

{#if table !== null}
	<Filters
		id={on}
		filters={selection === null ? explore.filters : []}
		{others}
		{columns}
		held={itemColumns(view, table)}
		values={(column) => columnValues({ dataset: view.id, table, version: version(table), column })}
		failed={read.error && !read.current
			? { error: read.error, again: () => void read.refresh() }
			: null}
		onchange={(next) => void explore.filterBy(next)}
	/>
{/if}
