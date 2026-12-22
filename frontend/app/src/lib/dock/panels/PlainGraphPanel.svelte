<script lang="ts">
	/**
	 * The Graph of a table nobody stamped, from the columns a person picked (`#lib/plain/setup.ts`): an edge
	 * table's from and to, or a self-referencing table's id and the id each row points to. Until it is set up,
	 * the panel is its set-up form, which shows what a bounded read of the picked columns holds before it is
	 * drawn.
	 *
	 * The viewer answers the heaviest edges and the best-connected nodes in the shape the stamped graph lays
	 * out, drawn by the same d3-force layout and WebGPU renderer (`#lib/graph/force-layout.ts`,
	 * `#lib/graph/gpu-graph.svelte`). Picking a node opens its detail (its group, its degree, its
	 * neighbours, each of which re-centres the selection) and lists the rows that name it in the Rows panel,
	 * by the set-up's own columns (`plain.pickNode`). What the read left out is said in the panel's footer.
	 */
	import { untrack } from 'svelte';
	import { observeSize } from '#lib/element-size.ts';
	import { Loader2, Settings2, X } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { appearance } from '@ui-kit/core/appearance';
	import { derivedGraph, tableProfile } from '#lib/api/derived.api.ts';
	import { buildHuePalette } from '#lib/atlas/atlas-colors.ts';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import { themeBackground } from '#lib/gpu/css-color.ts';
	import { gpuUnsupportedReason } from '#lib/gpu/gpu-support.ts';
	import GraphActs from '#lib/graph/GraphActs.svelte';
	import GraphCanvas from '#lib/graph/GraphCanvas.svelte';
	import GraphHistory from '#lib/graph/GraphHistory.svelte';
	import GraphPaths from '#lib/graph/GraphPaths.svelte';
	import { plainSteps } from '#lib/plain/graph-steps.svelte.ts';
	import GraphLegend from '#lib/graph/GraphLegend.svelte';
	import { relationName } from '#lib/graph/graph-look.ts';
	import NoTable from '#lib/plain/NoTable.svelte';
	import SetupForm from '#lib/plain/SetupForm.svelte';
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import {
		bothCuts,
		counted,
		extentCut,
		notesCut,
		type FooterFields,
	} from '#lib/dock/panel-footer.ts';
	import PanelHelp from '#lib/dock/PanelHelp.svelte';
	import { plain } from '#lib/plain/plain.svelte.ts';
	import type { GraphSetup } from '#lib/api/setups.ts';
	import { missingColumns } from '#lib/plain/setup.ts';
	import ReadFailure from '#lib/dock/ReadFailure.svelte';
	import RowsPanel from './RowsPanel.svelte';
	import { writtenVersion } from '#lib/api/reading.ts';

	const facts = $derived(plain.facts);
	const table = $derived(plain.table);
	const info = $derived(facts && table ? (facts.tables[table] ?? null) : null);
	const setup = $derived(plain.setups.graph);
	const missing = $derived(
		setup && info
			? missingColumns(
					setup,
					info.columns.map((c) => c.name),
				)
			: [],
	);
	const args = $derived(
		facts && table && info ? { dataset: facts.id, table, version: writtenVersion(info) } : null,
	);
	const editing = $derived(plain.editing.graph || setup === undefined);
	const profile = $derived(args && editing ? tableProfile(args) : null);
	const read = $derived(
		args && setup && !editing && missing.length === 0 ? derivedGraph({ ...args, setup }) : null,
	);
	const graph = $derived(read?.current ?? null);
	const steps = plainSteps;
	/** The panel's own size: what the graph is laid out for as it is first drawn, and again when the reader asks for a fit
	 *  once the canvas has taken another shape. */
	let panelSize = $state.raw({ width: 0, height: 0 });
	steps.measure = () => {
		const [width, height] = gh > 0 ? [gw, gh] : [panelSize.width, panelSize.height];
		return height > 0 ? width / Math.max(1, height - 44) : undefined;
	};
	// Another answer is another graph; the one held is drawn as the reader left it, wherever the dock mounts the panel.
	$effect.pre(() => {
		const answered = graph;
		if (answered) untrack(() => steps.of(answered));
	});
	const drawn = $derived(steps.shown);
	const laid = $derived(steps.laid);
	const relations = $derived(
		Array.from(laid.edgeRow, (e) => relationName('', drawn.edges.description[e] ?? '')),
	);
	const weights = $derived(Float64Array.from(laid.edgeRow, (e) => drawn.edges.weight[e] ?? 1));

	let gpuReason = $state<string | null | undefined>(undefined);
	void gpuUnsupportedReason().then((reason) => (gpuReason = reason));

	// The page's background, read again whenever the theme, mode or accent changes.
	const background = $derived((void appearance.resolved, themeBackground()));
	/** The groups, most common first, each with its hue. */
	const groups = $derived.by(() => {
		if (!graph) return [];
		const counts: Record<string, number> = {};
		for (const type of drawn.nodes.type) counts[type] = (counts[type] ?? 0) + 1;
		const ranked = Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
		const palette = buildHuePalette(Math.max(1, ranked.length), appearance.dark);
		return ranked.map(([name, count], i) => ({ name, count, rgb: palette[i]! }));
	});
	const nodeRgb = $derived.by(() => {
		if (!graph) return new Uint8Array(0);
		const hue = Object.fromEntries(groups.map((g) => [g.name, g.rgb]));
		const rgb = new Uint8Array(drawn.nodes.length * 3);
		drawn.nodes.type.forEach((type, i) => {
			const c = hue[type];
			if (c) rgb.set([c.r, c.g, c.b], i * 3);
		});
		return rgb;
	});
	/** The group the legend shows alone, of the graph it was picked in; null shows every one. */
	let picked = $state.raw<{ of: unknown; group: string } | null>(null);
	const isolated = $derived(picked !== null && picked.of === graph ? picked.group : null);
	const shown = $derived(
		isolated === null || !graph
			? null
			: Uint8Array.from(drawn.nodes.type, (type) => (type === isolated ? 1 : 0)),
	);

	/** The node at `index` of the layout, built from the nodes' columns for the one place that shows it. */
	function nodeAt(
		index: number | null,
	): { id: string; name: string; type: string; mentions: number } | null {
		const { nodes } = drawn;
		if (index === null || index < 0 || index >= nodes.length) return null;
		return {
			id: nodes.id[index] ?? '',
			name: nodes.name[index] ?? '',
			type: nodes.type[index] ?? '',
			mentions: nodes.mentions[index] ?? 0,
		};
	}

	const chosen = $derived(plain.linked?.of === 'graph' ? plain.linked.id : null);
	const detail = $derived.by(() => {
		if (!graph || chosen === null) return null;
		const node = nodeAt(laid.idToIdx.get(chosen) ?? null);
		if (!node) return null;
		const name = (id: string): string => nodeAt(laid.idToIdx.get(id) ?? null)?.name ?? id;
		// One chip per neighbour and direction, with every relation the edges between them carry.
		const linked: Record<string, { id: string; name: string; out: boolean; relations: string[] }> =
			{};
		const { source, target, description } = drawn.edges;
		for (let e = 0; e < drawn.edges.length; e++) {
			const out = source[e] === chosen;
			if (!out && target[e] !== chosen) continue;
			const other = (out ? target[e] : source[e]) ?? '';
			const key = `${out ? '>' : '<'}${other}`;
			linked[key] ??= { id: other, name: name(other), out, relations: [] };
			const relation = description[e];
			if (relation && !linked[key].relations.includes(relation)) {
				linked[key].relations.push(relation);
			}
		}
		return { node, neighbours: Object.values(linked).slice(0, 60) };
	});

	let gw = $state(0);
	let gh = $state(0);

	/** Maximized, the panel lists the node's rows itself, as a page of its own would. */
	const maximized = $derived(dockControl.maximized === 'graph');
	/** The panel's own width: the rows stand beside it only where both fit. */
	const beside = $derived(maximized && panelSize.width >= 768);

	function pick(id: string, name: string): void {
		plain.pickNode('graph', id, name);
		if (dockControl.maximized !== 'graph') dockControl.reveal('results');
	}

	/** A node picked in the graph: the other end of the paths asked for, else the one whose rows are listed. */
	async function onselect(id: string): Promise<void> {
		if (steps.pathFrom === null) pick(id, steps.nameOf(id));
		else if (await steps.pathTo(id)) follow(0);
	}

	/** List the rows naming any of `ids`. */
	function listRows(ids: readonly string[], what: string): void {
		plain.pickNodes(ids, what);
		if (!maximized) dockControl.reveal('results');
	}

	function follow(index: number): void {
		steps.followed = index;
		const { route } = steps;
		if (route) listRows(route, `${steps.nameOf(route[0]!)} to ${steps.nameOf(route.at(-1)!)}`);
	}

	const n = (v: number): string => v.toLocaleString();

	/** What the graph draws; every edge, node or row its build left out, the read's own bound last; and how its ids
	 *  were read, which is a note, not something left out. */
	const footer = $derived.by((): FooterFields | undefined => {
		if (!graph) return undefined;
		const d = graph.diagnostics;
		const loops = drawn.edges.length - laid.edgeRow.length;
		const left = [
			...(d.cut_edges > 0 || d.cut_nodes > 0
				? [`the heaviest of ${counted(d.nodes, 'node')} and ${counted(d.edges, 'edge')} kept`]
				: []),
			...(d.unmatched_targets > 0 && setup?.shape === 'self'
				? [`${counted(d.unmatched_targets, 'reference')} to no row`]
				: []),
			...(d.dropped_weights > 0
				? [`${counted(d.dropped_weights, 'row')} left out: their weight is no finite number`]
				: []),
			...(d.clipped_keys > 0 ? [`${counted(d.clipped_keys, 'long id')} cut`] : []),
		];
		return {
			shown: `${counted(drawn.nodes.length, 'node')} and ${counted(drawn.edges.length, 'edge')}`,
			cut: bothCuts(notesCut(left), extentCut(d.extent)),
			notes: [
				...(d.mixed_types
					? ['The from and to columns hold different kinds of value, so 1 and “1” are two nodes.']
					: []),
				...(loops > 0
					? [
							`${counted(loops, 'edge')} ${loops === 1 ? 'joins' : 'join'} a node to itself, with no line`,
						]
					: []),
			],
			ms: read?.ms ?? null,
		};
	});
</script>

{#snippet more()}
	<GraphHistory {steps} />
	<Button variant="ghost" size="xs" onclick={() => plain.edit('graph')}>
		<Settings2 /> Change set-up…
	</Button>
	<PanelHelp
		title="How to read the graph"
		items={[
			'A node is a value of the from or to column; an edge, the rows that join two.',
			'An edge’s width is its weight, by the column the set-up names, else how many rows join the two.',
			'A node’s size is how many others it is joined to; the small ones underneath are joined to none.',
			'Click a node to list in Rows the rows that name it, and a group in the legend to show it alone.',
			'Double-click a node to add its neighbours around it, the heaviest first and at most 100; again takes them away.',
			'Right-click a node for the rest: its neighbours alone, or the paths from it to another. A path’s nodes are numbered in order.',
			'Undo takes back a step on the graph, and every act has a key while the graph has the focus: the sheet below lists them.',
			'Drag to move the map, and scroll to zoom.',
		]}
	/>
{/snippet}

<PanelFrame name="Graph" more={graph ? more : undefined} {footer}>
	<div
		class="flex h-full min-h-0 flex-col"
		{@attach observeSize((width, height) => (panelSize = { width, height }))}
	>
		{#if !args}
			<NoTable />
		{:else if editing}
			<div class="min-h-0 flex-1 overflow-auto">
				{#if profile?.error && !profile.current}
					<div class="grid h-full place-items-center">
						<ReadFailure
							what="The table's columns could not be read."
							error={profile.error}
							onretry={() => void profile.refresh()}
						/>
					</div>
				{:else if !profile?.current}
					<p class="text-muted-foreground p-6 text-center text-sm" role="status">
						Reading a sample of the table to suggest columns…
					</p>
				{:else}
					<SetupForm
						panel="graph"
						dataset={args.dataset}
						profile={profile.current}
						current={setup}
						onconfirm={(next) => plain.setUp('graph', next as GraphSetup)}
						oncancel={setup ? () => plain.edit('graph', false) : undefined}
					/>
				{/if}
			</div>
		{:else if missing.length > 0}
			<div class="m-auto flex max-w-sm flex-col items-center gap-2 p-6 text-center" role="alert">
				<p class="text-sm font-medium">This graph cannot be drawn</p>
				<p class="text-muted-foreground text-xs">
					Its set-up names {missing.length === 1 ? 'a column' : 'columns'} the table no longer holds:
					<span class="text-foreground font-mono">{missing.join(', ')}</span>.
				</p>
				<Button size="sm" onclick={() => plain.edit('graph')}>Set up again</Button>
			</div>
		{:else if read?.error && !graph}
			<div class="grid h-full place-items-center">
				<ReadFailure
					what="The graph could not be drawn."
					error={read.error}
					onretry={() => void read.refresh()}
				/>
			</div>
		{:else if !graph}
			<p class="text-muted-foreground m-auto flex items-center gap-2 text-sm" role="status">
				<Loader2 class="size-4 animate-spin" /> Linking the rows…
			</p>
		{:else}
			<div class="@container flex min-h-0 flex-1">
				<div class="flex min-h-0 min-w-0 flex-1 flex-col @2xl:flex-row">
					<div
						class="relative min-h-60 flex-1"
						{@attach observeSize((w, h) => ([gw, gh] = [w, h]))}
					>
						{#if gpuReason}
							<div
								class="flex h-full flex-col items-center justify-center gap-1 px-6 text-center text-sm"
							>
								<span class="text-destructive">{gpuReason}</span>
								<span class="text-muted-foreground"
									>The graph draws with WebGPU; the rows work without it.</span
								>
							</div>
						{:else if gpuReason === null && gw > 0 && gh > 0 && drawn.nodes.length > 0}
							<GraphCanvas
								{steps}
								typeOf={(type) => type}
								{relations}
								{weights}
								{nodeRgb}
								{shown}
								width={gw}
								height={gh}
								{background}
								selected={chosen}
								onselect={(id) => void onselect(id)}
								onrows={listRows}
							/>
						{:else if graph.nodes.length === 0}
							<p class="text-muted-foreground grid h-full place-items-center text-sm">
								These columns link no rows.
							</p>
						{/if}
						{#if gpuReason === null && (groups.length > 1 || (groups[0]?.name ?? '') !== '')}
							<GraphLegend
								entries={groups.map(({ name, count, rgb }) => ({
									type: name,
									name: name || '(none)',
									count,
									color: `rgb(${rgb.r} ${rgb.g} ${rgb.b})`,
								}))}
								{isolated}
								onisolate={(group) => (picked = group === null ? null : { of: graph, group })}
							/>
						{/if}
					</div>
					{#if steps.paths}
						<GraphPaths {steps} onfollow={follow} />
					{:else if detail}
						<aside
							aria-labelledby="plain-node-heading"
							class="border-border bg-card max-h-[45%] w-full shrink-0 overflow-auto border-t p-3 @2xl:max-h-none @2xl:w-72 @2xl:border-t-0 @2xl:border-l"
						>
							<div class="flex items-start justify-between gap-2">
								<h3 id="plain-node-heading" class="text-sm font-semibold break-words">
									{detail.node.name}
								</h3>
								<Button
									variant="ghost"
									size="icon-xs"
									aria-label="Close {detail.node.name}"
									onclick={() => plain.reset()}><X /></Button
								>
							</div>
							<div class="text-muted-foreground mt-1 flex flex-wrap gap-1 text-xs">
								{#if detail.node.name !== detail.node.id}
									<span class="bg-secondary rounded-full px-2 py-0.5 font-mono"
										>{detail.node.id}</span
									>
								{/if}
								{#if detail.node.type}<span class="bg-secondary rounded-full px-2 py-0.5"
										>{detail.node.type}</span
									>{/if}
								<span class="bg-secondary rounded-full px-2 py-0.5"
									>{setup?.weight ? 'weight' : 'degree'} {n(detail.node.mentions)}</span
								>
							</div>
							<GraphActs {steps} id={detail.node.id} />
							<p class="text-muted-foreground mt-3 text-xs">
								{beside ? 'Beside the graph are' : 'The Rows panel lists'} the rows whose
								<span class="font-mono">{setup?.source}</span>
								or
								<span class="font-mono">{setup?.target}</span> is this node.
							</p>
							{#if detail.neighbours.length > 0}
								<h4
									class="text-muted-foreground mt-3 mb-1 text-xs font-medium tracking-wide uppercase"
								>
									Linked
								</h4>
								<div class="flex flex-wrap gap-1">
									{#each detail.neighbours as nb (`${nb.id}-${nb.out}`)}
										<button
											type="button"
											class="border-border bg-secondary hover:bg-muted/60 focus-visible:ring-ring/50 rounded-full border px-2 py-0.5 text-xs outline-none focus-visible:ring-3"
											title={nb.relations.join(', ') || nb.name}
											onclick={() => pick(nb.id, nb.name)}
										>
											<span aria-hidden="true">{nb.out ? '→ ' : '← '}</span><span class="sr-only"
												>{nb.out ? 'to ' : 'from '}</span
											>{nb.name}<span class="text-muted-foreground"
												>{nb.relations.length > 0 ? ` · ${nb.relations.join(', ')}` : ''}</span
											>
										</button>
									{/each}
								</div>
							{/if}
						</aside>
					{/if}
				</div>
				{#if beside}
					<!-- Maximized, the graph stands in for its page: the rows its node names, beside it. -->
					<div class="border-border w-[28rem] max-w-[45%] shrink-0 border-l">
						<RowsPanel />
					</div>
				{/if}
			</div>
		{/if}
	</div>
</PanelFrame>
