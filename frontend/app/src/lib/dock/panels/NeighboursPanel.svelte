<script lang="ts">
	/**
	 * The inspector's Similar tab: the items nearest the one selected, by the vectors the dataset declares
	 * (`#lib/dock/NeighboursList.svelte`). Its footer counts them, says how they were compared and how long that took, and
	 * sends the ones listed to a project.
	 */
	import type { Hit } from '@workbench/explorer-api';
	import { activeView } from '@workbench/explorer-api/descriptor';
	import NeighboursList from '#lib/dock/NeighboursList.svelte';
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import PanelHelp from '#lib/dock/PanelHelp.svelte';
	import SendAction from '#lib/explore/components/send-action.svelte';
	import { neighbours } from '#lib/explore/neighbours.svelte.ts';
	import { scaleOf } from '#lib/explore/nearness.ts';
	import { namesByKey, selectionKeys } from '#lib/explore/send.ts';
	import { itemName } from '#lib/item-name.ts';

	const view = activeView();
	const read = $derived(neighbours.read());
	const answer = $derived(read?.current ?? null);
	const listed = $derived<Hit[]>(answer?.rows.objects() ?? []);
	const compared = $derived(answer?.compared ?? null);
	const scale = $derived(scaleOf(compared?.metric ?? null));
	/** How the items were compared, in sentences. */
	const how = $derived(
		compared === null || compared.metric === null
			? []
			: [
					`Compared by ${compared.vectors}${compared.model ? `, made by ${compared.model}` : ''}`,
					`${scale.name}: ${scale.means}`,
					compared.indexed
						? 'Ranked by the column’s vector index, which may miss a near one'
						: 'The column has no index over every row, so every vector was compared',
				],
	);
</script>

{#snippet more()}
	<PanelHelp
		title="How to read the similar items"
		items={[
			'The items whose stored vectors are nearest the selected item’s, nearest first.',
			`Each shows its distance and a bar, fuller the nearer. ${scale.name}: ${scale.means}`,
			'Choose one to open it in Player and Values. The list stays on the item it was asked of; Nearest to the open item asks again.',
			'The Atlas rings them and joins them to their item while this tab is in front.',
		]}
	/>
{/snippet}

{#snippet action()}
	<SendAction
		keys={selectionKeys(listed, (h) => view.keyPath(h))}
		names={namesByKey(
			listed,
			(h) => view.keyPath(h),
			(h) => itemName(view, h),
		)}
		total={listed.length}
		from={{
			dataset: view.id,
			...view.readFrom(view.defaultSearchTable?.row_table ?? null),
			mediaKind: view.mediaKind,
		}}
		origin="neighbours"
		empty={read?.error && !answer
			? 'No similar items are listed.'
			: 'Select an item that others are like, then send what is listed to a project.'}
		busy={read && !answer && !read.error ? 'The nearest items are still being found.' : null}
	/>
{/snippet}

<PanelFrame
	name="Similar"
	{more}
	footer={read
		? {
				shown: answer
					? answer.compared.why === null
						? `${listed.length} nearest · ${scale.name.toLowerCase()}`
						: '0 nearest'
					: read.error
						? null
						: 'Finding the nearest items…',
				notes: how,
				ms: answer ? read.ms : null,
			}
		: undefined}
	action={read ? action : undefined}
>
	<NeighboursList />
</PanelFrame>
