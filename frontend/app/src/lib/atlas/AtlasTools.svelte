<script lang="ts">
	/**
	 * The atlas's tools, drawn by its panel in its toolbar's groups (`part`) from what the map hands up (`mapState`,
	 * `atlas-tools.ts`): the projection (Scope), the selection as a chip with Show as results beside it (Filters), the
	 * drag tool, pictures, the colouring and the legend (View; the pictures and then the colouring fold into More when the
	 * line has no room for them, `FitItem`), and the display settings and Help (More). What a tool
	 * sets is the panel's, bound here and in the map; what it asks of the map is a call the panel makes on it.
	 */
	import {
		Hand,
		Images,
		Lasso,
		List as ListIcon,
		ListPlus,
		Settings2,
		Waves,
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
	import type { AtlasTool, ThumbPlacement } from '@workbench/atlas';
	import type { AtlasMapState } from './atlas-tools.ts';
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
	}: {
		part: 'scope' | 'filters' | 'modes' | 'more';
		mapState: AtlasMapState;
		mode: AtlasTool;
		pointSize: number;
		filterAlpha: number;
		legendOpen: boolean;
		/** How far the panel's lines gave way: the pictures and the colouring folded into More are drawn there. */
		fit: FitState;
		onspace: (space: AtlasSpace) => void;
		onseed: () => void;
		onclear: () => void;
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
	const gestures = $derived([
		colours
			? 'Drag to lasso a region, or click a legend entry to select its points.'
			: 'Drag to lasso a region and select its points.',
		colours
			? 'Click a point to play it; point at one to light its group.'
			: 'Click a point to play it.',
		'Contours mark where points crowd, each line twice as crowded as the last; Density, in More, turns them off.',
		'Scroll to zoom; with Pan, or a shift- or middle-drag, move the map.',
	]);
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

{#snippet legend()}
	<FitTip tip="Legend">
		{#snippet control(props)}
			<Button
				{...props}
				variant={legendOpen ? 'secondary' : 'ghost'}
				size="xs"
				aria-label="Legend"
				aria-pressed={legendOpen}
				onclick={() => (legendOpen = !legendOpen)}
			>
				<ListIcon /><span data-fit-word>Legend</span>
			</Button>
		{/snippet}
	</FitTip>
{/snippet}

{#if part === 'scope'}
	<div class="flex items-center gap-0.5" role="group" aria-label="Projection">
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
	<FitItem id="atlas-seed" steps="icon:1,more:5">{@render seed()}</FitItem>
{:else if part === 'modes'}
	<FitItem id="atlas-tool" steps="icon:1">
		<div class="flex items-center gap-0.5" role="group" aria-label="Tool">
			{@render tool('lasso', 'Lasso', 'Lasso: drag to select a region')}
			{@render tool(
				'pan',
				'Pan',
				'Pan: drag to move (or shift- or middle-drag in any mode; scroll to zoom)',
			)}
		</div>
	</FitItem>
	<FitItem id="atlas-pictures" steps="icon:1,more:2">{@render pictures()}</FitItem>
	{#if colours}
		<FitItem id="atlas-colour" steps="icon:1,more:3">{@render colour()}</FitItem>
	{/if}
	<!-- The legend, behind a toggle where the map is too narrow to hold it beside its points (the map's own layout). An
	     item drawn or not, never hidden by the panel's width: its measured width must not depend on the row's. -->
	{#if colours && !mapState.legendBeside}
		<FitItem id="atlas-legend" steps="icon:1,more:4">{@render legend()}</FitItem>
	{/if}
{:else}
	{#if fit.stage('atlas-seed') >= 2}{@render seed()}{/if}
	{#if colours && !mapState.legendBeside && fit.stage('atlas-legend') >= 2}{@render legend()}{/if}
	{#if fit.stage('atlas-pictures') >= 2}{@render pictures()}{/if}
	{#if colours && fit.stage('atlas-colour') >= 2}<div class="px-2 py-1">
			{@render colour()}
		</div>{/if}
	<!-- density: where the points crowd, as a wash and contours under them -->
	<GatedAction
		allowed={mapState.density === null}
		action="Show density"
		reason={mapState.density ?? ''}
	>
		<Button
			variant={crossFilter.density && mapState.density === null ? 'secondary' : 'ghost'}
			size="xs"
			aria-label="Show density"
			aria-pressed={crossFilter.density && mapState.density === null}
			onclick={() => (crossFilter.density = !crossFilter.density)}
		>
			<Waves /> Density
		</Button>
	</GatedAction>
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
					How visible the points a search or a selection leaves out are (left: hidden).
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
