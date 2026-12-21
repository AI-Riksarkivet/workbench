<script lang="ts">
	/**
	 * The dock's atlas: the dataset's embedding map (`#lib/atlas/AtlasMap.svelte`), linked both ways to the
	 * Results panel through `explore`. The search's hits light up on the map and the rest dims; a point
	 * clicked opens in the Player; a lasso or a legend pick can be shown as the results.
	 *
	 * Maximized, the panel stands in for the page it replaced: the map beside its own player, over a table
	 * of what the map has selected (a lasso, or a legend's cluster or category). Docked or maximized, what the map has
	 * selected is sent to a project whole from the panel's footer, which says how many it sends. A row a link opened (`row=`, `explore.openLinked`) is centred on once, when its point arrives
	 * (`explore.centreOn`). The selection and the colour choice are the map's store's
	 * (`#lib/atlas/cross-filter.svelte.ts`), so maximizing and restoring keeps them.
	 */
	import { observeSize } from '#lib/element-size.ts';
	import type { Hit } from '@workbench/explorer-api';
	import { activeView } from '@workbench/explorer-api/descriptor';
	import { ResizableSplit } from '@ui-kit/core/resizable-split';
	import AtlasMap from '#lib/atlas/AtlasMap.svelte';
	import AtlasTools from '#lib/atlas/AtlasTools.svelte';
	import type { AtlasMapState, AtlasTool } from '#lib/atlas/atlas-tools.ts';
	import { DIM_ALPHA } from '#lib/atlas/atlas-colors.ts';
	import { crossFilter } from '#lib/atlas/cross-filter.svelte.ts';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import ColumnsMenu from '#lib/explore/components/columns-menu.svelte';
	import HitTable from '#lib/explore/components/hit-table.svelte';
	import { fieldColumnKey, hitColumns } from '#lib/explore/columns.ts';
	import PlayerPane from '#lib/explore/components/player-pane.svelte';
	import { explore } from '#lib/explore/explore.svelte.ts';
	import { loadCols, persistCols } from '#lib/explore/table-columns.ts';
	import { FitState } from '#lib/dock/fit.svelte.ts';
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import SendAction from '#lib/explore/components/send-action.svelte';
	import { itemName } from '#lib/item-name.ts';
	import { namesByKey, selectionKeys } from '#lib/explore/send.ts';

	const view = activeView();
	const maximized = $derived(dockControl.maximized === 'atlas');

	// The search's hits dim the map's other points: the map's filter follows the results, once the map
	// has indexed its points (a search run before the points arrived is applied when they do).
	$effect(() => {
		const hits = explore.hits;
		const indexed = !crossFilter.keyToIndex.empty;
		if (!explore.browsing && hits.length > 0 && indexed) crossFilter.setFilteredFromHits(hits);
		else crossFilter.clearFilter();
	});

	const active = (): Hit | null => explore.active;
	/** A point opened from the map: docked, it plays in the Player panel, brought in front. */
	const setActive = (hit: Hit | null): void => {
		explore.active = hit;
		if (hit && !maximized) dockControl.reveal('player');
	};

	/** The selection's rows the map read (its first thousand), and how many points it holds. */
	let rows = $state.raw<Hit[]>([]);
	let selected = $state(0);

	const COLS_KEY = 'workbench-atlas-columns-v2';
	const offered = hitColumns(view);
	let shown = $state(
		loadCols(COLS_KEY, [
			'thumbnail',
			...view.metadataFields.map((m) => fieldColumnKey(m.field)),
			'start',
			'text',
			'caption',
		]).filter((key) => offered.some((c) => c.key === key)),
	);

	function toggleColumn(key: string): void {
		shown = shown.includes(key) ? shown.filter((k) => k !== key) : [...shown, key];
		persistCols(COLS_KEY, shown);
	}

	// The map's tools are this panel's, drawn in its toolbar from what the map hands up (`state`), and what they set is
	// held here, so it outlives the map's remounts (docked, maximized, narrow); what they ask of the map is a call on
	// the map drawn now (`atlas`), which is none while it is gone.
	let atlas = $state<ReturnType<typeof AtlasMap> | null>(null);
	let mapState = $state.raw<AtlasMapState | null>(null);
	let mode = $state<AtlasTool>('lasso');
	let pointSize = $state(0);
	let filterAlpha = $state(DIM_ALPHA);
	let legendOpen = $state(false);

	let width = $state(0);
	const narrow = $derived(width > 0 && width < 768);
	/** How far the toolbar's line gave way: what it folded into More, the tools draw there. */
	const fit = new FitState();
	let narrowTab = $state<'selection' | 'player'>('selection');
	/** A row of the selection opened: narrow, the player is the tab beside the table. */
	function open(hit: Hit | null): void {
		explore.active = hit;
		if (hit && narrow) narrowTab = 'player';
	}
</script>

{#snippet map()}
	<AtlasMap
		bind:active={active, setActive}
		centreOn={explore.centreOn}
		onCentred={(seq) => explore.centred(seq)}
		onSeedSearch={(rowids) => {
			void explore.showMapSelection(rowids, rowids.length);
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
		bind:legendOpen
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
			bind:legendOpen
			{fit}
			onspace={(space) => void atlas?.switchSpace(space)}
			onseed={() => atlas?.seedSearch()}
			onclear={() => atlas?.clearSelection()}
		/>
	{/if}
{/snippet}

{#snippet scope()}{@render tools('scope')}{/snippet}
{#snippet filters()}{@render tools('filters')}{/snippet}
{#snippet modes()}{@render tools('modes')}{/snippet}
{#snippet more()}{@render tools('more')}{/snippet}

{#snippet player()}
	<section class="bg-muted/30 h-full min-h-0 overflow-auto" aria-label="Player">
		<PlayerPane
			hit={explore.active}
			idle="Click a point on the map, or a row of the selection, to play it."
		/>
	</section>
{/snippet}

{#snippet selection()}
	<section
		class="bg-card/30 flex h-full min-h-0 flex-col"
		aria-labelledby="atlas-selection-heading"
	>
		<div class="border-border flex items-center gap-2 border-b px-3 py-1 text-xs">
			<h3 id="atlas-selection-heading" class="text-foreground font-medium">Selection</h3>
			<div class="ml-auto"><ColumnsMenu columns={offered} {shown} ontoggle={toggleColumn} /></div>
		</div>
		<div class="min-h-0 flex-1 overflow-auto">
			{#if rows.length > 0}
				<HitTable hits={rows} active={explore.active} visible={shown} onselect={open} />
			{:else}
				<p class="text-muted-foreground p-3 text-xs">
					Lasso a region, or pick a cluster in the legend, to list its rows.
				</p>
			{/if}
		</div>
	</section>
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
		from={{ dataset: view.id, version: view.rowTableVersion, mediaKind: view.mediaKind }}
		origin="atlas"
		empty="Lasso a region, or pick a cluster in the legend, to select the items to send."
		busy={mapState?.tableLoading ? 'The selection’s rows are still being read.' : null}
	/>
{/snippet}

<PanelFrame
	{fit}
	name="Atlas"
	scope={mapState?.drawing && mapState.spaceTabs.length > 1 ? scope : undefined}
	filters={mapState?.drawing && mapState.selectionCount > 0 ? filters : undefined}
	modes={mapState?.drawing ? modes : undefined}
	more={mapState?.drawing ? more : undefined}
	footer={mapState?.footer ?? undefined}
	action={mapState?.drawing ? action : undefined}
>
	<div class="h-full min-h-0" {@attach observeSize((w) => (width = w))}>
		{#if !maximized}
			{@render map()}
		{:else if width === 0}
			<!-- Measured on the first frame: the arrangement depends on the panel's own width. -->
		{:else if narrow}
			<ResizableSplit
				orientation="vertical"
				storageKey="workbench-atlas-narrow-split"
				initial={0.55}
				minLeft={200}
				minRight={160}
			>
				{#snippet left()}
					{@render map()}
				{/snippet}
				{#snippet right()}
					<div class="border-border flex h-full min-h-0 flex-col border-t">
						<div
							role="tablist"
							aria-label="Below the map"
							class="border-border flex gap-1 border-b p-1"
						>
							{#each [['selection', 'Selection'], ['player', 'Player']] as const as [value, label] (value)}
								<button
									type="button"
									role="tab"
									id="atlas-tab-{value}"
									aria-selected={narrowTab === value}
									aria-controls="atlas-tabpanel"
									class={[
										'focus-visible:ring-ring/50 h-8 rounded-md px-3 text-sm outline-none focus-visible:ring-3',
										narrowTab === value
											? 'bg-secondary text-foreground'
											: 'text-muted-foreground hover:text-foreground',
									]}
									onclick={() => (narrowTab = value)}>{label}</button
								>
							{/each}
						</div>
						<div
							id="atlas-tabpanel"
							role="tabpanel"
							aria-labelledby="atlas-tab-{narrowTab}"
							class="min-h-0 flex-1"
						>
							{#if narrowTab === 'selection'}
								{@render selection()}
							{:else}
								{@render player()}
							{/if}
						</div>
					</div>
				{/snippet}
			</ResizableSplit>
		{:else}
			<ResizableSplit
				orientation="vertical"
				storageKey="workbench-atlas-vsplit"
				initial={0.66}
				minLeft={260}
				minRight={140}
			>
				{#snippet left()}
					<ResizableSplit
						storageKey="workbench-atlas-split"
						initial={0.66}
						minLeft={420}
						minRight={280}
					>
						{#snippet left()}
							{@render map()}
						{/snippet}
						{#snippet right()}
							{@render player()}
						{/snippet}
					</ResizableSplit>
				{/snippet}
				{#snippet right()}
					<div class="border-border h-full min-h-0 border-t">
						{@render selection()}
					</div>
				{/snippet}
			</ResizableSplit>
		{/if}
	</div>
</PanelFrame>
