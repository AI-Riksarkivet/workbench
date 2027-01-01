<script module lang="ts">
	/** The treemap's layout, noise toggle and drill, kept across the dock remounting the panel (moved,
	 *  maximized, popped out) and started afresh for another dataset. */
	const kept = $state<{
		dataset: string | null;
		view: 'drill' | 'nested' | 'flow';
		showNoise: boolean;
		drill: string[];
	}>({ dataset: null, view: 'drill', showNoise: false, drill: [] });
</script>

<script lang="ts">
	/**
	 * The dataset's topic hierarchy as a dock panel: a zoomable treemap or a flow (Sankey), read from the
	 * viewer's topics door as the person (`#lib/api/topics.api.ts`). Choosing a topic is a
	 * filter like any other, beside those in force: the Results panel lists its rows, the Atlas lights them up, and a
	 * row opens in the Player. Maximized, the panel stands in for the page it replaced: the map alone until a topic is
	 * chosen, then the topic's rows beside it, playable in place.
	 */
	import { TOPIC, type RowFilter } from '@workbench/explorer-api/row-filters';
	import { observeSize } from '@ui-kit/core/element-size';
	import { topicTree } from '#lib/api/topics.api.ts';
	import MapPanes from '#lib/atlas/MapPanes.svelte';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import { explore } from '#lib/explore/explore.svelte.ts';
	import ReadFailure from '#lib/dock/ReadFailure.svelte';
	import SearchRowsPanel from '#lib/explore/components/search-rows-panel.svelte';
	import TopicTreemap from '#lib/topics/topic-treemap.svelte';
	import TreeCrumbs from '#lib/topics/TreeCrumbs.svelte';
	import TreeModes from '#lib/topics/TreeModes.svelte';
	import FitItem from '#lib/dock/FitItem.svelte';
	import { FitState } from '#lib/dock/fit.svelte.ts';
	import NoiseToggle from '#lib/topics/NoiseToggle.svelte';
	import { treeCount, treePath } from '#lib/topics/tree-view.ts';
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import FilterChip from '#lib/dock/FilterChip.svelte';
	import PanelHelp from '#lib/dock/PanelHelp.svelte';
	import { counted } from '#lib/words.ts';
	import type { FooterFields } from '#lib/dock/panel-footer.ts';

	const isTopic = ({ column, op }: RowFilter): boolean => column === TOPIC && op === 'eq';
	const dataset = $derived(explore.dataset ?? '');
	const read = $derived(topicTree(dataset));
	const chosen = $derived(explore.filters.find(isTopic)?.value ?? null);
	const maximized = $derived(dockControl.maximized === 'tree');

	// Another dataset's treemap starts at its root, in the default layout. The dataset page mounts its
	// panels afresh for each dataset, so this is read when the panel mounts.
	if (kept.dataset !== explore.dataset) {
		kept.dataset = explore.dataset;
		kept.view = 'drill';
		kept.showNoise = false;
		kept.drill = [];
	}

	let width = $state(0);
	const narrow = $derived(width > 0 && width < 768);

	/** Filter the dataset by `topic`, in place of the one chosen before; docked, the Results panel comes in front to list
	 *  its rows. */
	function choose(topic: string): void {
		const others = explore.filters.filter((f) => !isTopic(f));
		void explore.filterBy([...others, { column: TOPIC, op: 'eq', value: topic }]);
		if (!maximized) dockControl.reveal('results');
	}

	const clear = (): void => void explore.filterBy(explore.filters.filter((f) => !isTopic(f)));

	const hierarchy = $derived(
		read.current?.built && read.current.hierarchy ? read.current.hierarchy : null,
	);
	const noiseLabel = $derived(read.current?.noise_label ?? '');
	/** How far the toolbar gave way: the More menu draws the layouts it folded. */
	const fit = new FitState();
	/** What the level shown counts, and what the noise toggle hides of it. */
	const footer = $derived.by((): FooterFields | undefined => {
		if (hierarchy === null) return undefined;
		const level = treePath(hierarchy, kept.drill).at(-1) ?? hierarchy;
		const { shown, hidden } = treeCount(level, noiseLabel, kept.showNoise);
		return {
			shown: `${counted(shown, 'row')}${hidden > 0 ? `, ${counted(hidden, 'row')} with no topic hidden` : ''}`,
			ms: read.ms,
		};
	});
</script>

{#snippet scope()}
	{#if hierarchy}
		<TreeCrumbs
			{hierarchy}
			{noiseLabel}
			chosen={!!chosen}
			bind:drill={kept.drill}
			onShowResults={choose}
		/>
	{/if}
{/snippet}

{#snippet modes()}
	<FitItem id="tree-layout" steps="icon:1,more:4"><TreeModes bind:view={kept.view} /></FitItem>
{/snippet}

{#snippet more()}
	{#if fit.stage('tree-layout') >= 2}<div class="px-1 py-1">
			<TreeModes bind:view={kept.view} />
		</div>{/if}
	{#if noiseLabel !== ''}<NoiseToggle bind:showNoise={kept.showNoise} />{/if}
	<PanelHelp
		title="How to read the tree"
		items={[
			'A cell’s area is how many rows carry its topic.',
			'Click a branch to go into it, and a step of the path above to come back up.',
			'Click a topic with no branches under it, or Show results, to list its rows in Results.',
			'Rows no topic took are hidden until “Show rows with no topic”.',
		]}
	/>
{/snippet}

{#snippet filters()}
	{#if chosen}
		<FitItem id="tree-topic" steps="truncate:5:72">
			<FilterChip
				label={chosen}
				title="Topic: {chosen}"
				clear="Clear the topic {chosen}"
				onclear={clear}
			/>
		</FitItem>
	{/if}
{/snippet}

<PanelFrame
	{fit}
	name="Tree"
	scope={hierarchy ? scope : undefined}
	filters={chosen && !maximized ? filters : undefined}
	modes={hierarchy ? modes : undefined}
	{more}
	{footer}
>
	<div class="relative h-full min-h-0" {@attach observeSize((w) => (width = w))}>
		{#if read.error && !read.current}
			<div class="grid h-full place-items-center">
				<ReadFailure
					what="The topics could not be loaded."
					error={read.error}
					onretry={() => void read.refresh()}
				/>
			</div>
		{:else if !read.current}
			<div class="text-muted-foreground grid h-full place-items-center text-sm" role="status">
				Reading the topics…
			</div>
		{:else if !read.current.built || !read.current.hierarchy}
			<div class="grid h-full place-items-center p-6 text-center">
				<div class="max-w-sm">
					<p class="text-foreground text-sm font-medium">No topics yet</p>
					<p class="text-muted-foreground mt-1 text-xs">
						This dataset declares a topic hierarchy, but none has been written to its topics table
						yet.
					</p>
				</div>
			</div>
		{:else if width > 0}
			{@const tree = read.current.hierarchy}
			{@const noiseLabel = read.current.noise_label ?? ''}
			{#snippet map()}
				<TopicTreemap
					hierarchy={tree}
					{noiseLabel}
					onShowResults={choose}
					view={kept.view}
					showNoise={kept.showNoise}
					bind:drill={kept.drill}
				/>
			{/snippet}
			{#snippet rows()}
				<SearchRowsPanel title={chosen ?? ''} empty="No rows carry this topic." onClose={clear} />
			{/snippet}
			{@const listed = maximized && chosen !== null}
			<MapPanes
				{map}
				storageKey="workbench-tree-pane"
				beside={listed && !narrow ? { title: chosen ?? '', content: rows } : null}
			/>
			{#if listed && narrow}
				<!-- No room beside the map: over it. -->
				<div class="absolute inset-0 z-10">{@render rows()}</div>
			{/if}
		{/if}
	</div>
</PanelFrame>
