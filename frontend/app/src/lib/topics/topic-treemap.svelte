<script lang="ts">
	/**
	 * Topic treemap (the Tree panel) with three views + a noise toggle.
	 *
	 * The LayerChart <Treemap> computes the rectangular layout from the topic
	 * hierarchy (`getTopics().hierarchy`); we draw the cells as SVG:
	 *
	 *   • "Flat" (drill)  — one level at a time. Click a branch to zoom in, a
	 *     breadcrumb to zoom out. The focused, low-clutter view.
	 *   • "Nested" — every level at once, children nested inside their parent
	 *     (parent label in the top strip). See sub-structure without drilling.
	 *   • "Flow" — a Sankey of the same hierarchy (<TopicSankey>): ribbon width
	 *     = chunk count, every level as a column.
	 *
	 * Clicking a leaf (or "Show results") opens the topic's results via
	 * `onShowResults` (the Tree panel lists them in the Results panel). The
	 * noise bucket (unclustered chunks) is hidden by default — toggle "Show
	 * noise" to bring it back (shown muted). Topic names are the data's own;
	 * the chrome is English.
	 */
	import { counted } from '#lib/dock/panel-footer.ts';
	import { observeSize } from '#lib/element-size.ts';
	import { Chart, Svg } from 'layerchart';
	import { Treemap } from 'layerchart/hierarchy';
	import { hierarchy as d3hierarchy, type HierarchyRectangularNode } from 'd3-hierarchy';
	import { scaleOrdinal } from 'd3-scale';
	import { schemeTableau10 } from 'd3-scale-chromatic';
	import type { TopicNode } from '@workbench/explorer-api';
	import TopicSankey from './topic-sankey.svelte';
	import { pruneNoise, treePath } from './tree-view.ts';

	// `noiseLabel` is the unclustered-bucket name, sourced from /api/topics
	// (topic_tree.py:NOISE_LABEL) — never hardcoded here, so the two can't drift.
	let {
		hierarchy,
		noiseLabel,
		onShowResults,
		view = 'drill',
		showNoise = false,
		drill = $bindable([]),
		count = (n: number) => counted(n, 'chunk'),
	}: {
		hierarchy: TopicNode;
		noiseLabel: string;
		/** Open a topic's results (the panel decides where: the Results panel, or beside the map). */
		/** Open a node's results: its name, and the node itself (a set-up tree's carries the `id` its rows are
		 *  filtered by). */
		onShowResults: (name: string, node: TopicNode) => void;
		/** The layout shown: the panel's, which its toolbar sets (`TreeModes.svelte`). */
		view?: 'drill' | 'nested' | 'flow';
		showNoise?: boolean;
		/** The NAMES of the branches descended into below the root: the panel's, which a click on a branch extends and
		 *  its toolbar's path (`TreeCrumbs.svelte`) shortens. */
		drill?: string[];
		/** A cell's value in words, its noun agreeing with it: "1 chunk", "4 rows". */
		count?: (n: number) => string;
	} = $props();

	// The chart's box, measured in its own window (`#lib/element-size.ts`) and handed to layerchart, whose own
	// measuring observes from the page's window and so never follows a popped-out panel's. Until it is measured
	// layerchart reads the box itself.
	let chartW = $state(0);
	let chartH = $state(0);

	const fmt = (n: number) => n.toLocaleString();
	const sumLeaves = (d: TopicNode) => (d.children?.length ? 0 : (d.value ?? 0));

	let hovered = $state<string | null>(null);

	// Drill stack: NAMES of the branches descended into below the root, resolved
	// against the `hierarchy` prop each time — never against the pruned display
	// copy, so the noise toggle (and its hidden-count hint) keeps working after a
	// drill. `current` is the deepest node shown.
	const path = $derived(treePath(hierarchy, drill));
	const current = $derived(path.at(-1) ?? hierarchy);

	const displayData = $derived(showNoise ? current : pruneNoise(current, noiseLabel));

	// d3 hierarchy for the shown node: branches contribute 0 (leaves carry the
	// chunk count), so the treemap areas sum cleanly. Largest topics first.
	const root = $derived(
		d3hierarchy<TopicNode>(displayData)
			.sum(sumLeaves)
			.sort((a, b) => (b.value ?? 0) - (a.value ?? 0)),
	);

	// Nested view reserves a top strip per branch for its label; drill view doesn't.
	const pad = $derived(
		view === 'nested'
			? { paddingInner: 2, paddingOuter: 2, paddingTop: 16 }
			: { paddingInner: 3, paddingOuter: 0, paddingTop: 0 },
	);

	/** Fresh scale per displayed level, seeded with a deterministic domain (the
	 *  level's topics, largest-first — the render order). A component-lifetime
	 *  ordinal scale accumulates its domain across drills, so hues depended on
	 *  visit order and diverged from the Sankey's per-mount scale. */
	// Noise is excluded from the domain (it renders muted, never a scheme hue),
	// so toggling "Show noise" can't shift every real topic's colour by a slot.
	// MUST stay identical to the Sankey's topNames filter.
	const color = $derived(
		scaleOrdinal<string, string>(schemeTableau10).domain(
			(root.children ?? []).map((c) => c.data.name).filter((n) => n !== noiseLabel),
		),
	);
	/** A node's hue = its broadest (depth-1) ancestor, so a topic + its
	 *  sub-topics share a colour family across both views. */
	function nodeFill(node: HierarchyRectangularNode<TopicNode>): string {
		if (node.data.name === noiseLabel) return 'var(--color-muted)';
		const top = node.ancestors().find((n) => n.depth === 1);
		return color(top?.data.name ?? node.data.name);
	}

	const isInteractive = (node: TopicNode) => node.name !== noiseLabel;

	function onCell(node: HierarchyRectangularNode<TopicNode>) {
		if (!isInteractive(node.data)) return;
		if (node.data.children?.length) {
			// Push the FULL name path from the displayed root down to the clicked
			// branch: in Nested view a depth≥2 branch is NOT a direct child of
			// `current`, and pushing its bare name would never resolve in `path` —
			// worse, the unresolvable entry stayed in `drill` and silently broke
			// all further drilling until a reload.
			const names = node
				.ancestors()
				.reverse()
				.slice(1) // drop the displayed root (= `current`)
				.map((a) => a.data.name);
			drill = [...drill, ...names];
		} else {
			showResults(node.data);
		}
	}

	function showResults(node: TopicNode) {
		onShowResults(node.name, node);
	}

	/** The flow names a node only: the first node shown under that name. */
	function showNamed(name: string) {
		const find = (node: TopicNode): TopicNode | undefined =>
			node.name === name ? node : node.children?.map(find).find((found) => found !== undefined);
		showResults(find(displayData) ?? { name });
	}

	/** Trim a label to roughly fit a cell's width (no SVG text clipping). */
	function fit(name: string, width: number): string {
		const max = Math.floor((width - 12) / 7.2);
		if (max < 2) return '';
		return name.length > max ? `${name.slice(0, max - 1)}…` : name;
	}
</script>

<div class="flex h-full w-full flex-col">
	<!-- Treemap / Sankey canvas -->
	<div
		class="min-h-0 flex-1 p-2 {view === 'flow' ? 'px-6' : ''}"
		{@attach observeSize((w, h) => ([chartW, chartH] = [w, h]), 'content')}
	>
		{#if view === 'flow'}
			<TopicSankey data={displayData} {noiseLabel} onSelect={showNamed} />
		{:else}
			<Chart data={root} width={chartW || undefined} height={chartH || undefined}>
				<Svg>
					<Treemap hierarchy={root} {...pad}>
						{#snippet children({ nodes }: { nodes: HierarchyRectangularNode<TopicNode>[] })}
							{@const visible =
								view === 'nested'
									? nodes.filter((n) => n.depth >= 1)
									: nodes.filter((n) => n.depth === 1)}
							{#each visible as node (node
								.ancestors()
								.map((a) => a.data.name)
								.join('›'))}
								{@const w = node.x1 - node.x0}
								{@const h = node.y1 - node.y0}
								{@const isBranch = !!node.data.children?.length}
								{@const isNoise = node.data.name === noiseLabel}
								{@const interactive = !isNoise}
								{@const header = view === 'nested' && isBranch}
								{@const label = fit(node.data.name, w)}
								<!-- Hover identity = the full path, NOT the name: topic names
                     repeat across branches (the noise bucket everywhere, some
                     sub-topics share their parent's name), and a name match
                     co-highlighted every same-named cell. -->
								{@const pathKey = node
									.ancestors()
									.map((a) => a.data.name)
									.join('›')}
								{@const hot = hovered === pathKey}
								<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
								<g
									role={interactive ? 'button' : undefined}
									tabindex={interactive ? 0 : undefined}
									class={interactive ? 'cursor-pointer' : 'cursor-not-allowed'}
									onclick={() => onCell(node)}
									onkeydown={(e) => {
										if (interactive && (e.key === 'Enter' || e.key === ' ')) {
											e.preventDefault();
											onCell(node);
										}
									}}
									onmouseenter={() => (hovered = pathKey)}
									onmouseleave={() => (hovered = null)}
								>
									<title
										>{node.data.name} — {count(node.value ?? 0)}{isBranch
											? ' (click to zoom in)'
											: interactive
												? ' (click to show results)'
												: ' (unclustered)'}</title
									>
									<rect
										x={node.x0}
										y={node.y0}
										width={w}
										height={h}
										rx={view === 'nested' ? 4 : 3}
										fill={nodeFill(node)}
										fill-opacity={isNoise ? 0.3 : header ? 0.4 : 1}
										opacity={hot ? 1 : 0.92}
										stroke="var(--color-background)"
										stroke-width={hot ? 2 : 1}
									/>
									{#if label && w > 44}
										{#if header}
											{#if h > 16}
												<text
													x={node.x0 + 6}
													y={node.y0 + 12}
													class="pointer-events-none fill-white text-xs font-semibold"
													style="paint-order: stroke; stroke: rgba(0,0,0,0.4); stroke-width: 2.5px;"
												>
													{label}
												</text>
											{/if}
										{:else if h > 22}
											<text
												x={node.x0 + 7}
												y={node.y0 + (view === 'nested' ? 13 : 17)}
												class="pointer-events-none fill-white {view === 'nested'
													? 'text-xs'
													: 'text-[12px]'} font-semibold"
												style="paint-order: stroke; stroke: rgba(0,0,0,0.35); stroke-width: 2.5px;"
											>
												{label}
											</text>
											{#if h > (view === 'nested' ? 28 : 38)}
												<text
													x={node.x0 + 7}
													y={node.y0 + (view === 'nested' ? 26 : 33)}
													class="pointer-events-none fill-white/85 text-[0.7rem] tabular-nums"
													style="paint-order: stroke; stroke: rgba(0,0,0,0.3); stroke-width: 2px;"
												>
													{fmt(node.value ?? 0)}
												</text>
											{/if}
										{/if}
									{/if}
								</g>
							{/each}
						{/snippet}
					</Treemap>
				</Svg>
			</Chart>
		{/if}
	</div>
</div>
