<script lang="ts">
	/**
	 * The dock's atlas: the dataset's embedding map (`#lib/atlas/DatasetMap.svelte`), linked both ways to the
	 * Results panel through `explore`. Every item the search's words and the filters find lights up on the map and the
	 * rest dims, or is not drawn (`#lib/atlas/lit.svelte.ts`); a point
	 * clicked opens in the inspector; a lasso or a legend pick can be shown as the results.
	 *
	 * Maximized, the map fills the panel (`#lib/atlas/MapPanes.svelte`): a point opened plays in a pane beside it, which
	 * lists the items most like it in the Player's place when asked (`#lib/dock/NeighboursList.svelte`), and
	 * a selection (a lasso, or a legend's cluster or category) has one under it, its rows or its statistics
	 * (`#lib/atlas/SelectionStatistics.svelte`), each with a close. Docked, that pane is the statistics alone, opened when asked for: the rows
	 * are the Results panel's to list there. Docked or maximized, what the map has selected is sent to a project whole from the panel's footer, which says how many it
	 * sends. A row a link opened (`row=`, `explore.openLinked`) is centred on once, when its point arrives
	 * (`explore.centreOn`). The selection and the colour choice are the map's store's
	 * (`#lib/atlas/cross-filter.svelte.ts`), so maximizing and restoring keeps them.
	 */
	import type { Hit } from '@workbench/explorer-api';
	import { activeTable, activeView } from '@workbench/explorer-api/descriptor';
	import type { RowFilter } from '@workbench/explorer-api/row-filters';
	import { Button } from '@ui-kit/core/button';
	import { GatedAction } from '@ui-kit/core/gated-action';
	import NeighboursList from '#lib/dock/NeighboursList.svelte';
	import OpenSelection from '#lib/atlas/OpenSelection.svelte';
	import MapPanes from '#lib/atlas/MapPanes.svelte';
	import SelectionSwitch from '#lib/atlas/SelectionSwitch.svelte';
	import { selectionPane } from '#lib/atlas/selection-pane.svelte.ts';
	import StatisticsButton from '#lib/atlas/StatisticsButton.svelte';
	import SelectionStatistics from '#lib/atlas/SelectionStatistics.svelte';
	import AtlasTools from '#lib/atlas/AtlasTools.svelte';
	import type { AtlasMapState } from '#lib/atlas/atlas-tools.ts';
	import DatasetMap from '#lib/atlas/DatasetMap.svelte';
	import {
		ATLAS_KEYS,
		clearSelection,
		clearsSelection,
		DIM_ALPHA,
		type AtlasTool,
	} from '@workbench/atlas';
	import { LitMap } from '#lib/atlas/lit.svelte.ts';
	import { filterColumns } from '#lib/api/explore.api.ts';
	import { groupFilter, itemsTable } from '#lib/explore/filters/item-columns.ts';
	import { chipFocus } from '#lib/explore/filters/chip-focus.svelte.ts';
	import ItemFilters from '#lib/explore/filters/ItemFilters.svelte';
	import { crossFilter } from '#lib/atlas/cross-filter.svelte.ts';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import { dockRail } from '#lib/dock/dock-rail.svelte.ts';
	import { PANEL_ICONS } from '#lib/dock/panel-icons.ts';
	import ColumnsMenu from '#lib/explore/components/columns-menu.svelte';
	import HitTable from '#lib/explore/components/hit-table.svelte';
	import { hitColumns, standingHitColumns } from '#lib/explore/columns.ts';
	import PlayerPane from '#lib/explore/components/player-pane.svelte';
	import { explore } from '#lib/explore/explore.svelte.ts';
	import { similarGate } from '#lib/explore/pane-capabilities.ts';
	import { TableColumns } from '#lib/explore/table-columns.svelte.ts';
	import { FitState } from '#lib/dock/fit.svelte.ts';
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import SendAction from '#lib/explore/components/send-action.svelte';
	import { itemName } from '#lib/item-name.ts';
	import { shortcuts } from '#lib/shell/shortcuts.svelte.ts';
	import { namesByKey, selectionKeys } from '#lib/explore/send.ts';

	const view = activeView();
	const similar = similarGate(view);
	const maximized = $derived(dockControl.maximized === 'atlas');

	const lit = new LitMap(crossFilter.map, () => crossFilter.spaceOf(view));
	const table = itemsTable(view, activeTable());
	/** The filter that asks for the legend's group selected, where the viewer offers its column. */
	const group = $derived.by((): RowFilter | null => {
		const picked = crossFilter.map.pickedGroup;
		if (picked === null || table === null) return null;
		const filter = groupFilter(view, table, crossFilter.spaceOf(view), picked);
		const same = (f: RowFilter): boolean => f.column === filter?.column && f.op === 'eq';
		if (explore.filters.some(same)) return null;
		const offered = filterColumns(view.id).current ?? [];
		return offered.some((c) => c.name === filter?.column && c.operators.includes('eq'))
			? filter
			: null;
	});
	/** Keep a group's rows by a filter, which takes the place of its selection, and the focus of the button pressed. */
	function keep(filter: RowFilter, from: HTMLElement): void {
		chipFocus.asked = { panel: 'atlas', made: 'filter', from };
		atlas?.clearSelection();
		void explore.filterBy([...explore.filters, filter]);
	}

	/** The selection's rows the map read (its first thousand), and how many points it holds. */
	let rows = $state.raw<Hit[]>([]);
	let selected = $state(0);

	/** A selection is ranked by nothing, and its pane is narrow: where a part begins says enough of its time. */
	const cols = new TableColumns(
		'workbench-atlas-columns-v3',
		hitColumns(view).filter(({ key }) => key !== 'score'),
		standingHitColumns(view).filter((key) => !['play', 'end', 'duration'].includes(key)),
	);

	// The map's tools are this panel's, drawn in its toolbar from what the map hands up (`state`), and what they set is
	// held here, so it outlives the map's remounts (docked, maximized, narrow); what they ask of the map is a call on
	// the map drawn now (`atlas`), which is none while it is gone.
	let atlas = $state<ReturnType<typeof DatasetMap> | null>(null);
	let mapState = $state.raw<AtlasMapState | null>(null);
	let mode = $state<AtlasTool>('pan');
	let pointSize = $state(0);
	let filterAlpha = $state(DIM_ALPHA);
	$effect(() =>
		shortcuts.offer(() => [
			{
				heading: 'The Atlas',
				note: 'While the focus is in the Atlas.',
				items: Object.values(ATLAS_KEYS),
			},
		]),
	);

	/** How far the toolbar's line gave way: what it folded into More, the tools draw there. */
	const fit = new FitState();

	// The pane beside the maximized map shows the item open until the reader closes it, which lets go of nothing; the next
	// point opens it again. The one under it stands as they left it (`selectionPane`).
	let closedPlayer = $state.raw<Hit | null>(null);
	/** Whether the pane beside the maximized map lists the open item's neighbours in place of playing it. */
	let listsNear = $state(false);
	const playing = $derived(explore.active !== null && explore.active !== closedPlayer);
	/** What was picked on the map, as it was last shown as the results. */
	let handed = $state.raw<object | null>(null);
	/** Whether Results lists this selection in view: it is sent from there then, never from both. */
	const listed = $derived(
		handed !== null &&
			handed === crossFilter.map.gesture &&
			explore.mapSelection?.of === 'atlas' &&
			(dockRail.current?.shown.includes('results') ?? false),
	);
	/** Whether there are rows of a selection to list, or to wait for: the map itself says why they could not be read. */
	const holds = $derived(
		mapState !== null && mapState.selectionCount > 0 && mapState.selectionRows !== 'failed',
	);
</script>

{#snippet map()}
	<DatasetMap
		lit={lit.said}
		active={explore.active}
		onopen={(hit) => explore.openItem(hit)}
		centreOn={explore.centreOn}
		onCentred={(seq) => explore.centred(seq)}
		onSeedSearch={(shown, whole) => {
			handed = crossFilter.map.gesture;
			void explore.showMapSelection(crossFilter.spaceOf(view), shown, whole);
			dockControl.reveal('results');
		}}
		onSelectionHits={(hits, total) => {
			rows = hits.objects();
			selected = total;
		}}
		bind:this={atlas}
		bind:mode
		bind:pointSize
		bind:filterAlpha
		bind:legendOpen={selectionPane.legend}
		onstate={(next) => (mapState = next)}
	/>
{/snippet}

{#snippet tools(part: 'scope' | 'filters' | 'modes' | 'more')}
	{#if mapState}
		<AtlasTools
			{part}
			{mapState}
			bind:mode
			bind:pointSize
			bind:filterAlpha
			bind:legendOpen={selectionPane.legend}
			{fit}
			onspace={(space) => atlas?.switchSpace(space)}
			onseed={() => atlas?.seedSearch()}
			onclear={(from) => void clearSelection(crossFilter.map, from)}
			{group}
			onfilter={keep}
		/>
	{/if}
{/snippet}

{#snippet scope()}{@render tools('scope')}{/snippet}
{#snippet filters()}
	<ItemFilters on="atlas" />
	{#if (mapState?.selectionCount ?? 0) > 0}
		{@render tools('filters')}
		{#if !maximized}
			<StatisticsButton bind:open={selectionPane.docked} />
		{/if}
		{#if maximized && !selectionPane.maximized}<OpenSelection id="atlas-rows" />{/if}
	{/if}
{/snippet}
{#snippet modes()}{@render tools('modes')}{/snippet}
{#snippet more()}{@render tools('more')}{/snippet}

{#snippet player()}
	<PlayerPane hit={explore.active} />
{/snippet}

{#snippet near()}
	<NeighboursList />
{/snippet}

{#snippet besideTools()}
	<GatedAction allowed={similar === null} action="Similar" reason={similar ?? ''}>
		<Button
			variant={listsNear ? 'secondary' : 'ghost'}
			size="xs"
			aria-pressed={listsNear}
			onclick={() => (listsNear = !listsNear)}><PANEL_ICONS.neighbours /> Similar</Button
		>
	</GatedAction>
{/snippet}

{#snippet selectionTools()}
	{#if selectionPane.shows === 'items'}
		<ColumnsMenu
			columns={cols.offered}
			shown={cols.shownKeys}
			ontoggle={(key) => cols.toggle(key)}
		/>
	{/if}
	<SelectionSwitch bind:shows={selectionPane.shows} items="Items" />
{/snippet}

{#snippet selection()}
	{#if selectionPane.shows === 'statistics' || !maximized}
		<SelectionStatistics />
	{:else if rows.length > 0}
		<HitTable
			hits={rows}
			active={explore.active}
			columns={cols}
			onselect={(hit) => explore.openItem(hit)}
		/>
	{:else}
		<p class="text-muted-foreground p-3 text-xs" role="status">Reading the selection’s rows…</p>
	{/if}
{/snippet}

{#snippet action()}
	<SendAction
		keys={selectionKeys(rows, (h) => view.keyPath(h))}
		names={namesByKey(
			rows,
			(h) => view.keyPath(h),
			(h) => itemName(view, h),
		)}
		total={selected}
		from={{
			dataset: view.id,
			...view.readFrom(view.defaultSearchTable?.row_table ?? null),
			mediaKind: view.mediaKind,
		}}
		origin="atlas"
		empty={mapState && mapState.colorOptions.length > 1
			? 'Hold Shift and drag round some points, or select a group in the legend, to choose the items to send.'
			: 'Hold Shift and drag round some points to choose the items to send.'}
		busy={mapState?.selectionRows === 'reading'
			? 'The selection’s rows are still being read.'
			: mapState?.selectionRows === 'failed'
				? 'The selection’s rows could not be read.'
				: null}
	/>
{/snippet}

<PanelFrame
	{fit}
	name="Atlas"
	keys={clearsSelection(crossFilter.map)}
	scope={mapState?.drawing && mapState.spaceTabs.length > 1 ? scope : undefined}
	filters={mapState?.drawing && (table !== null || mapState.selectionCount > 0)
		? filters
		: undefined}
	modes={mapState?.drawing ? modes : undefined}
	more={mapState?.drawing ? more : undefined}
	footer={mapState?.footer ?? undefined}
	action={mapState?.drawing && !listed ? action : undefined}
>
	<MapPanes
		{map}
		storageKey="workbench-atlas-pane"
		beside={maximized && playing
			? {
					title: listsNear ? 'Nearest items' : 'Player',
					content: listsNear ? near : player,
					tools: besideTools,
					onclose: () => (closedPlayer = explore.active),
				}
			: null}
		under={holds && (maximized ? selectionPane.maximized : selectionPane.docked)
			? {
					title: maximized ? 'Selection' : 'Statistics',
					content: selection,
					tools: maximized ? selectionTools : undefined,
					onclose: () => (selectionPane[maximized ? 'maximized' : 'docked'] = false),
				}
			: null}
	/>
</PanelFrame>
