<script lang="ts">
	/** The statistics of the points selected on the dataset's map (`@workbench/atlas`'s), its numbers read from the viewer
	 *  as the person. */
	import { Statistics } from '@workbench/atlas';
	import { activeView } from '@workbench/explorer-api/descriptor';
	import { atlasDistribution } from '#lib/api/atlas.api.ts';
	import { reading } from '#lib/api/reading.ts';
	import { numberColumns } from '#lib/explore/columns.ts';
	import { failureText } from '#lib/failure.ts';
	import { crossFilter } from './cross-filter.svelte.ts';

	const view = activeView();
	const columns = $derived(numberColumns(view, crossFilter.space));
	const numbers = $derived(
		columns.length === 0
			? null
			: {
					of: `${view.id}\u0000${crossFilter.space}\u0000${reading.at(view.id)}`,
					columns,
					read: atlasDistribution(view.id, crossFilter.space),
				},
	);
</script>

<Statistics atlas={crossFilter.map} {numbers} failure={failureText} />
