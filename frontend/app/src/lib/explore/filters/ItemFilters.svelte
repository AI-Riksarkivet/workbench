<script lang="ts">
	/**
	 * The filters of the described dataset open, in the panel `on` (`./Filters.svelte`): one set for Results, which lists
	 * what meets them, and the Atlas, which lights it (`explore.filters`). What they narrow is a chip beside them: a selection
	 * listed in place of the search, or on the map the words searched for; and so is a query that waits to be run
	 * (`explore.unasked`).
	 */
	import { activeTable, activeView } from '@workbench/explorer-api/descriptor';
	import { columnValues } from '#lib/api/matches.api.ts';
	import { filterColumns } from '#lib/api/explore.api.ts';
	import { reading } from '#lib/api/reading.ts';
	import { counted } from '#lib/words.ts';
	import { explore, type Selection } from '#lib/explore/explore.svelte.ts';
	import Filters, { type OtherChip } from './Filters.svelte';
	import { columnName, itemColumns, itemsTable } from './item-columns.ts';

	let { on }: { on: 'results' | 'atlas' } = $props();

	const view = activeView();
	const table = itemsTable(view, activeTable());
	const read = $derived(filterColumns(view.id));
	const nameOf = (column: string): string => columnName(view, table, column);
	const columns = $derived(read.current?.map((c) => ({ ...c, label: nameOf(c.name) })) ?? null);

	/** The selection in the search's place: any that Results lists, and on the map one made elsewhere. */
	const selection = $derived(
		explore.mapSelection !== null && (on === 'results' || explore.mapSelection.of !== 'atlas')
			? explore.mapSelection
			: null,
	);
	/** A selection as its chip says it (the Atlas's stays listed once the map has let go of it, so it is not called
	 *  selected), and the whole of what it is of. */
	function said({ of, points, found, what }: Selection): { label: string; title?: string } {
		if (of === 'atlas') return { label: `Map: ${counted(points, 'point')}` };
		if (of === 'graph') return { label: `Graph: ${what}` };
		return {
			label: explore.loadingHits && found === 0 ? 'Query' : `Query: ${counted(found, 'row')}`,
			title: what,
		};
	}
	/** The query of a view somebody shared, which waits for the reader to run it. */
	const notRun = ({ asked, run }: NonNullable<typeof explore.unasked>): OtherChip => ({
		id: 'unasked',
		label: 'Query not run',
		title: `This shared view shows what a query finds: ${asked.text}`,
		clear: 'Remove the query',
		onclear: () => (explore.unasked = null),
		act: { label: 'Run', name: 'Run the query', run },
	});
	const others = $derived.by((): OtherChip[] => {
		if (selection !== null) {
			const { of } = selection;
			return [
				{
					id: 'selection',
					...said(selection),
					clear:
						of === 'query'
							? 'Clear the query’s items'
							: `Clear the ${of === 'atlas' ? 'map' : of} selection`,
					onclear: () => explore.clearMapSelection(),
				},
			];
		}
		const waiting = explore.unasked === null ? [] : [notRun(explore.unasked)];
		const { q, image } = explore.spec;
		if (on === 'results' || (!q && !image)) return waiting;
		return [
			...waiting,
			{
				id: 'search',
				label: q ? `“${q}”` : 'Picture',
				title: 'What Results searches for',
				clear: 'Clear the search',
				onclear: () => explore.apply({ ...explore.spec, q: '', image: undefined }),
			},
		];
	});
</script>

{#if table !== null}
	<Filters
		id={on}
		filters={explore.filters}
		{others}
		{columns}
		{nameOf}
		held={itemColumns(view, table)}
		values={(column) =>
			columnValues({ dataset: view.id, table, version: reading.versionOf(view.id, table), column })}
		failed={read.error && !read.current
			? { error: read.error, again: () => void read.refresh() }
			: null}
		onchange={(next) => void explore.filterBy(next)}
	/>
{/if}
