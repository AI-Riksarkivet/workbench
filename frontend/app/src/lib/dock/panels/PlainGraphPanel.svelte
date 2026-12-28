<script lang="ts">
	/**
	 * The Graph of a table nobody stamped, from the columns a person picked (`#lib/plain/setup.ts`): an edge
	 * table's from and to, or a self-referencing table's id and the id each row points to. Until it is set up,
	 * the panel is its set-up form, which shows what a bounded read of the picked columns holds before it is
	 * drawn.
	 *
	 * The viewer answers the heaviest edges and the best-connected nodes in the shape the stamped graph lays
	 * out, drawn by the same package (`@workbench/graph`). Picking a node opens its detail (its group, how much of the rows
	 * or of their weight names it, its neighbours, each of which re-centres the selection) and lists the rows that name it in the Rows panel,
	 * by the set-up's own columns (`plain.pickNode`). What the read left out is said in the panel's footer.
	 */
	import { untrack } from 'svelte';
	import { observeSize } from '@ui-kit/core/element-size';
	import { Settings2 } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { Spinner } from '@ui-kit/core/spinner';
	import { appearance } from '@ui-kit/core/appearance';
	import { derivedGraph, tableProfile } from '#lib/api/derived.api.ts';
	import { buildHuePalette } from '@workbench/atlas/colours';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import DrawnGraph from '#lib/graph/DrawnGraph.svelte';
	import { theirRows } from '#lib/graph/graph-rows.ts';
	import {
		GraphActs,
		GraphAside,
		GraphNeighbours,
		GraphPaths,
		neighboursOf,
		typeCounts,
		type TypeLook,
	} from '@workbench/graph';
	import { plainSteps } from '#lib/plain/graph-steps.svelte.ts';
	import { unshownCut } from '#lib/graph/graph-footer.ts';
	import NoTable from '#lib/plain/NoTable.svelte';
	import SetupForm from '#lib/plain/SetupForm.svelte';
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import { counted } from '#lib/words.ts';
	import { bothCuts, extentCut, notesCut, type FooterFields } from '#lib/dock/panel-footer.ts';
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
	/** The panel's own size: what the graph is laid out for as it is first drawn. */
	let panelSize = $state.raw({ width: 0, height: 0 });
	// Another answer is another graph; the one held is drawn as the reader left it, wherever the dock mounts the panel.
	$effect.pre(() => {
		const answered = graph;
		if (answered) untrack(() => void steps.of(answered, panelSize));
	});
	const drawn = $derived(steps.shown);
	const laid = $derived(steps.laid);
	const weighed = (weight: number): string =>
		setup?.weight ? `${setup.weight} ${n(weight)}` : counted(weight, 'row');

	/** The groups, the most common first, each in the hue of its rank. */
	const groups = $derived.by((): ReadonlyMap<string, TypeLook> => {
		const ranked = typeCounts(drawn.nodes.type);
		const palette = buildHuePalette(Math.max(1, ranked.length), appearance.dark);
		return new Map(ranked.map(([name], i) => [name, { name, colour: palette[i]! }]));
	});

	/** The most neighbours a node's detail lists. */
	const MOST_LINKED = 60;
	const chosen = $derived(plain.linked?.of === 'graph' ? plain.linked.id : null);
	// It may be let go or named anew from beside the graph: by its detail, the Rows panel, a link.
	$effect.pre(() => {
		steps.selected = chosen;
	});
	const detail = $derived.by(() => {
		const i = chosen === null ? undefined : laid.idToIdx.get(chosen);
		if (!graph || chosen === null || i === undefined) return null;
		const { name, type, weight } = drawn.nodes;
		return {
			id: chosen,
			name: name[i] ?? '',
			type: type[i] ?? '',
			mentions: weight?.[i] ?? 0,
			...neighboursOf(drawn, chosen, MOST_LINKED),
		};
	});

	/** Maximized, the panel lists the node's rows itself, as a page of its own would. */
	const maximized = $derived(dockControl.maximized === 'graph');
	/** The panel's own width: the rows stand beside it only where both fit. */
	const beside = $derived(maximized && panelSize.width >= 768);

	/** List the rows naming `id`, the node selected. */
	function listRowsOf(id: string, name: string): void {
		plain.pickNode('graph', id, name);
		if (!maximized) dockControl.reveal('results');
	}

	/** List the rows naming any of `ids`. */
	function listRows(ids: readonly string[], what: string): void {
		plain.pickNodes(ids, what);
		if (!maximized) dockControl.reveal('results');
	}

	const n = (v: number): string => v.toLocaleString();

	/** What the graph draws; every edge, node or row its build left out, the read's own bound last; and how its ids
	 *  were read, which is a note, not something left out. */
	const footer = $derived.by((): FooterFields | undefined => {
		if (!graph || steps.arranging) return undefined;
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
			cut: bothCuts(bothCuts(notesCut(left), unshownCut(steps.unshown)), extentCut(d.extent)),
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
	<Button variant="ghost" size="xs" onclick={() => plain.edit('graph')}>
		<Settings2 /> Change set-up…
	</Button>
	<PanelHelp
		title="How to read the graph"
		items={[
			'A node is a value of the from or to column; an edge, the rows that join two.',
			'An edge’s width is its weight, by the column the set-up names, else how many rows join the two.',
			'A node’s size is how many others it is joined to; the small ones underneath are joined to none.',
			`Click a node to list in Rows the rows whose ${setup?.source} or ${setup?.target} it is, and a group in the legend to show it alone.`,
			'Double-click a node to add its neighbours around it, the heaviest first and at most 100; again takes them away.',
			'Right-click a node for the rest: its neighbours alone, or the paths from it to another. A path’s nodes are numbered in order.',
			'Back, beside the zoom, shows what you had before: the nodes drawn, the one selected and its rows. Nothing here changes the data. Every act has a key while the graph has the focus: the sheet below lists them.',
			'Drag a node to where you want it: those that relate to it alone come along. Drag beside one to move the whole graph, and scroll to zoom.',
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
		{:else if !graph || steps.arranging}
			<Spinner showLabel label="Linking the rows…" class="m-auto" />
		{:else}
			<div class="@container flex min-h-0 flex-1">
				<div class="flex min-h-0 min-w-0 flex-1 flex-col @2xl:flex-row">
					<div class="relative min-h-60 flex-1">
						<DrawnGraph
							graph={steps}
							look={(type) => groups.get(type) ?? { name: type }}
							legend={groups.size > 1 || !groups.has('')}
							{weighed}
							empty="These columns link no rows."
							undrawn="The graph draws with WebGPU; the rows work without it."
							onselect={(id) => listRowsOf(id, steps.nameOf(id))}
							onrows={listRows}
						/>
					</div>
					{#if steps.paths}
						<GraphPaths graph={steps} onfollow={listRows} />
					{:else if detail}
						{@const { id, name, type, mentions } = detail}
						<!-- Its value in the column, without the two characters before it that say the column's kind. -->
						{@const key = id.slice(2)}
						<GraphAside
							title={name}
							facts={[
								...(name === key ? [] : [key]),
								...(type === '' ? [] : [type]),
								weighed(mentions),
							]}
							onclose={() => plain.reset()}
						>
							<GraphActs graph={steps} {id} />
							<GraphNeighbours
								heading="Linked"
								neighbours={detail.neighbours}
								more={detail.more}
								onpick={(nb) => {
									steps.select(nb.id);
									listRowsOf(nb.id, nb.name);
								}}
								group={theirRows(`linked to ${name}`, listRows)}
							/>
						</GraphAside>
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
