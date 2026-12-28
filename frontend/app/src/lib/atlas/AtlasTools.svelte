<script lang="ts">
	/**
	 * The atlas's tools, drawn by its panel in its toolbar's groups (`part`) from what the map hands up (`mapState`,
	 * `atlas-tools.ts`): the projection (Scope), the selection as a chip with Show as results beside it (Filters), the
	 * drag tool, pictures, the colouring and the legend (View; the pictures, then the colouring and last the projection fold
	 * into More when the line has no room for them, `FitItem`), and the display settings and Help (More). What a tool
	 * sets is the panel's, bound here and in the map; what it asks of the map is a call the panel makes on it.
	 */
	import {
		Hand,
		Images,
		Lasso,
		List as ListIcon,
		ListFilter,
		ListPlus,
		Settings2,
	} from '@lucide/svelte';
	import { Button, buttonVariants } from '@ui-kit/core/button';
	import { GatedAction } from '@ui-kit/core/gated-action';
	import * as Popover from '@ui-kit/core/popover';
	import { Select } from '@ui-kit/core/select';
	import { Slider } from '@ui-kit/core/slider';
	import { Spinner } from '@ui-kit/core/spinner';
	import type { AtlasSpace } from '@workbench/explorer-api';
	import FilterChip from '#lib/dock/FilterChip.svelte';
	import FitItem from '#lib/dock/FitItem.svelte';
	import FitTip from '#lib/dock/FitTip.svelte';
	import type { FitState } from '#lib/dock/fit.svelte.ts';
	import PanelHelp from '#lib/dock/PanelHelp.svelte';
	import { activeView } from '@workbench/explorer-api/descriptor';
	import type { RowFilter } from '@workbench/explorer-api/row-filters';
	import type { AtlasTool, ThumbPlacement } from '@workbench/atlas';
	import type { AtlasMapState } from './atlas-tools.ts';
	import OnlyMatches from './OnlyMatches.svelte';
	import { crossFilter } from './cross-filter.svelte.ts';

	let {
		part,
		mapState,
		mode = $bindable(),
		pointSize = $bindable(),
		filterAlpha = $bindable(),
		legendOpen = $bindable(),
		fit,
		onspace,
		onseed,
		onclear,
		group,
		onfilter,
	}: {
		part: 'scope' | 'filters' | 'modes' | 'more';
		mapState: AtlasMapState;
		mode: AtlasTool;
		pointSize: number;
		filterAlpha: number;
		legendOpen: boolean | null;
		/** How far the panel's lines gave way: the pictures and the colouring folded into More are drawn there. */
		fit: FitState;
		onspace: (space: AtlasSpace) => void;
		onseed: () => void;
		onclear: (from: HTMLElement) => void;
		/** The filter that asks for the legend's group selected, where one does. */
		group: RowFilter | null;
		onfilter: (filter: RowFilter, from: HTMLElement) => void;
	} = $props();

	const view = activeView();
	const PLACEMENTS: readonly { value: ThumbPlacement; label: string; title: string }[] = [
		{ value: 'grid', label: 'Grid', title: 'Each picture at its cell’s centre, in a tidy grid' },
		{
			value: 'points',
			label: 'At points',
			title: 'Each picture at its point’s own position, following the shape of the data',
		},
	];
	const colorValues = $derived(new Set(mapState.colorOptions.map((o) => o.value)));
	/** Whether the points can be coloured by more than nothing, so there is a choice and a legend of it. */
	const colours = $derived(mapState.colorOptions.length > 1);
	const gestures = $derived(
		[
			'Drag to move the map, and scroll to zoom.',
			'Hold Shift and drag round some points to select them; with Lasso on, a drag alone does.',
			colours ? 'Click a name, or its row in the legend, to go to that part of the map.' : null,
			colours
				? 'Select a group in the legend and press Use as filter to keep its rows alone.'
				: null,
			'Click a point to play it.',
		].filter((line) => line !== null),
	);
</script>

{#snippet pictures()}
	<!-- pictures: each point drawn as its own item's picture where it is large enough on screen -->
	<GatedAction
		allowed={mapState.pictures.role !== null}
		action="Show pictures"
		reason={mapState.pictures.role === null ? mapState.pictures.reason : ''}
	>
		<FitTip
			tip={mapState.pictures.role === 'thumbnail'
				? 'Draw each point as its document’s thumbnail where there is room'
				: 'Draw each point as its item’s frame where there is room'}
			off={mapState.pictures.role === null}
		>
			{#snippet control(props)}
				<Button
					{...props}
					variant={mapState.picturesOn ? 'secondary' : 'ghost'}
					size="xs"
					aria-label="Show pictures"
					aria-pressed={mapState.picturesOn}
					onclick={() => crossFilter.setPictures(view.id, !mapState.picturesOn)}
				>
					<Images /><span data-fit-word>Pictures</span>
				</Button>
			{/snippet}
		</FitTip>
	</GatedAction>
{/snippet}

{#snippet colour()}
	<!-- colour by: bound straight to the store, narrowed to its options at the boundary -->
	<label class="flex items-center gap-1">
		<span class="text-muted-foreground" data-fit-word>Colour by</span>
		<Select
			size="xs"
			bind:value={
				() => mapState.colouredBy,
				(v) => {
					if (colorValues.has(v)) crossFilter.map.colorBy = v;
				}
			}
			options={[...mapState.colorOptions]}
			ariaLabel="Colour by"
		/>
	</label>
{/snippet}

{#snippet tool(value: AtlasTool, word: string, title: string)}
	<FitTip tip={title}>
		{#snippet control(props)}
			<Button
				{...props}
				variant={mode === value ? 'secondary' : 'ghost'}
				size="xs"
				aria-label={word}
				aria-pressed={mode === value}
				onclick={() => (mode = value)}
			>
				{#if value === 'lasso'}<Lasso />{:else}<Hand />{/if}<span data-fit-word>{word}</span>
			</Button>
		{/snippet}
	</FitTip>
{/snippet}

{#snippet seed()}
	<FitTip tip="Show the selection as the results: paging, the grid and the table">
		{#snippet control(props)}
			<Button {...props} variant="ghost" size="xs" aria-label="Show as results" onclick={onseed}>
				<ListPlus /><span data-fit-word>Show as results</span>
			</Button>
		{/snippet}
	</FitTip>
{/snippet}

{#snippet asFilter(filter: RowFilter)}
	<FitTip tip="Keep only the rows of “{filter.value}”, here and in Results">
		{#snippet control(props)}
			<Button
				{...props}
				variant="ghost"
				size="xs"
				aria-label="Use as filter"
				onclick={(event) => onfilter(filter, event.currentTarget)}
			>
				<ListFilter /><span data-fit-word>Use as filter</span>
			</Button>
		{/snippet}
	</FitTip>
{/snippet}

{#snippet legend()}
	<FitTip tip="Legend">
		{#snippet control(props)}
			<Button
				{...props}
				variant={mapState.legendShown ? 'secondary' : 'ghost'}
				size="xs"
				aria-label="Legend"
				aria-pressed={mapState.legendShown}
				onclick={() => (legendOpen = !mapState.legendShown)}
			>
				<ListIcon /><span data-fit-word>Legend</span>
			</Button>
		{/snippet}
	</FitTip>
{/snippet}

{#snippet spaces()}
	<div class="flex items-center gap-0.5" role="group" aria-label="Map by">
		<span class="text-muted-foreground mr-1 shrink-0" data-fit-word>Map by</span>
		{#each mapState.spaceTabs as t (t.value)}
			<Button
				variant={crossFilter.space === t.value ? 'secondary' : 'ghost'}
				size="xs"
				class={crossFilter.space === t.value ? '' : 'text-muted-foreground'}
				aria-pressed={crossFilter.space === t.value}
				disabled={t.disabled}
				title={t.title}
				onclick={() => onspace(t.value)}
			>
				{t.label}
			</Button>
		{/each}
	</div>
{/snippet}

{#if part === 'scope'}
	<FitItem id="atlas-space" steps="icon:4,more:8">{@render spaces()}</FitItem>
{:else if part === 'filters'}
	<!-- The selection's count is never folded away: the chip truncates to its floor, its count kept. -->
	<FitItem id="atlas-selection" steps="truncate:6:76">
		<FilterChip
			label="{mapState.selectionCount.toLocaleString()} selected"
			clear="Clear the selection"
			{onclear}
		/>
	</FitItem>
	{#if mapState.selectionRows === 'reading'}
		<Spinner size="sm" label="Reading the points selected" class="shrink-0" />
	{/if}
	{#if group}<FitItem id="atlas-group" steps="icon:1,more:6">{@render asFilter(group)}</FitItem
		>{/if}
	<FitItem id="atlas-seed" steps="icon:1,more:5">{@render seed()}</FitItem>
{:else if part === 'modes'}
	<FitItem id="atlas-tool" steps="icon:1">
		<div class="flex items-center gap-0.5" role="group" aria-label="Tool">
			{@render tool('pan', 'Pan', 'Drag to move the map; with Shift, to select')}
			{@render tool(
				'lasso',
				'Lasso',
				'Drag round points to select them; with Shift, to move the map',
			)}
		</div>
	</FitItem>
	{#if mapState.lit}
		<FitItem id="atlas-only" steps="icon:1,more:4"><OnlyMatches map={crossFilter.map} /></FitItem>
	{/if}
	<FitItem id="atlas-pictures" steps="icon:1,more:2">{@render pictures()}</FitItem>
	{#if colours}
		<FitItem id="atlas-colour" steps="icon:1,more:3">{@render colour()}</FitItem>
	{/if}
	{#if colours}
		<FitItem id="atlas-legend" steps="icon:1,more:4">{@render legend()}</FitItem>
	{/if}
{:else}
	{#if mapState.spaceTabs.length > 1 && fit.stage('atlas-space') >= 2}
		<div class="px-2 py-1">{@render spaces()}</div>
	{/if}
	{#if group && fit.stage('atlas-group') >= 2}{@render asFilter(group)}{/if}
	{#if mapState.lit && fit.stage('atlas-only') >= 2}<OnlyMatches map={crossFilter.map} />{/if}
	{#if fit.stage('atlas-seed') >= 2}{@render seed()}{/if}
	{#if colours && fit.stage('atlas-legend') >= 2}{@render legend()}{/if}
	{#if fit.stage('atlas-pictures') >= 2}{@render pictures()}{/if}
	{#if colours && fit.stage('atlas-colour') >= 2}<div class="px-2 py-1">
			{@render colour()}
		</div>{/if}
	<!-- display settings: the point size, how visible the points left out are, and where pictures are drawn -->
	<Popover.Root>
		<Popover.Trigger class={buttonVariants({ variant: 'ghost', size: 'xs' })}>
			<Settings2 /> Display
		</Popover.Trigger>
		<Popover.Content class="flex w-60 flex-col gap-3 p-3 text-xs" aria-label="Display settings">
			<div>
				<div class="text-muted-foreground mb-2 flex items-center justify-between">
					Point size <span class="font-mono">{pointSize === 0 ? 'auto' : pointSize}</span>
				</div>
				<Slider
					bind:value={pointSize}
					min={0}
					max={20}
					step={0.5}
					aria-label="Point size"
					aria-valuetext={pointSize === 0 ? 'auto' : undefined}
				/>
			</div>
			<div>
				<div class="text-muted-foreground mb-2 flex items-center justify-between">
					Dimmed opacity <span class="font-mono">{filterAlpha}</span>
				</div>
				<Slider bind:value={filterAlpha} min={0} max={160} aria-label="Dimmed opacity" />
				<p class="text-muted-foreground mt-2">
					How visible the points a filter, a search or a selection leaves out are.
				</p>
			</div>
			{#if mapState.picturesOn}
				<div role="group" aria-label="Picture placement" class="flex flex-col gap-1">
					<span class="text-muted-foreground">Pictures drawn</span>
					<div class="flex items-center gap-0.5">
						{#each PLACEMENTS as t (t.value)}
							<Button
								variant={crossFilter.picturePlacement === t.value ? 'secondary' : 'ghost'}
								size="xs"
								aria-pressed={crossFilter.picturePlacement === t.value}
								title={t.title}
								onclick={() => (crossFilter.picturePlacement = t.value)}
							>
								{t.label}
							</Button>
						{/each}
					</div>
				</div>
			{/if}
		</Popover.Content>
	</Popover.Root>
	<PanelHelp title="How to use the map" items={gestures} />
{/if}
