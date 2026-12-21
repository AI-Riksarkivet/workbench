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
	 * viewer's topics door as the person (`#lib/api/topics.api.ts`). Choosing a topic is the dataset's
	 * search for it (`explore`, `topic=`): the Results panel lists its rows, the Atlas lights them up, and a
	 * row opens in the Player. Maximized, the panel stands in for the page it replaced and lists the topic's
	 * rows beside the map, playable in place.
	 */
	import { observeSize } from '#lib/element-size.ts';
	import { ResizableSplit } from '@ui-kit/core/resizable-split';
	import { topicTree } from '#lib/api/topics.api.ts';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import { explore } from '#lib/explore/explore.svelte.ts';
	import { failureText } from '#lib/failure.ts';
	import LoadFailure from '#lib/shell/load-failure.svelte';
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
	import { counted, type FooterFields } from '#lib/dock/panel-footer.ts';

	const dataset = $derived(explore.dataset ?? '');
	const read = $derived(topicTree(dataset));
	const chosen = $derived(explore.spec.topic ?? null);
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

	/** Search the dataset for `topic`; docked, the Results panel comes in front to list it. */
	function choose(topic: string): void {
		explore.apply({ ...explore.spec, q: '', topic, image: undefined });
		if (!maximized) dockControl.reveal('results');
	}

	function clear(): void {
		explore.apply({ ...explore.spec, topic: undefined });
	}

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
			shown: `${counted(shown, 'chunk')}${hidden > 0 ? `, ${counted(hidden, 'noise chunk')} hidden` : ''}`,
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
			'A cell’s area is how many chunks carry its topic.',
			'Click a branch to go into it, and a step of the path above to come back up.',
			'Click a topic with no branches under it, or Show results, to list its chunks in Results.',
			'Noise is the chunks no topic took; it is hidden until Show noise.',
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
				<LoadFailure
					what="The topics could not be loaded."
					detail={failureText(read.error)}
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
			{#if !maximized}
				<div class="h-full min-h-0">{@render map()}</div>
			{:else if narrow}
				<!-- The map stays mounted under the rows, so its drill and view survive a topic. -->
				<div class="h-full min-h-0">{@render map()}</div>
				{#if chosen}
					<div class="absolute inset-0 z-10">
						<SearchRowsPanel title={chosen} empty="No rows carry this topic." onClose={clear} />
					</div>
				{/if}
			{:else}
				<ResizableSplit
					storageKey="workbench-tree-split"
					initial={0.68}
					minLeft={420}
					minRight={300}
				>
					{#snippet left()}
						{@render map()}
					{/snippet}
					{#snippet right()}
						<div class="border-border h-full min-h-0 border-l">
							{#if chosen}
								<SearchRowsPanel title={chosen} empty="No rows carry this topic." onClose={clear} />
							{:else}
								<div
									class="bg-card text-muted-foreground grid h-full place-items-center p-6 text-center text-xs"
								>
									Choose a topic to list its rows here.
								</div>
							{/if}
						</div>
					{/snippet}
				</ResizableSplit>
			{/if}
		{/if}
	</div>
</PanelFrame>
