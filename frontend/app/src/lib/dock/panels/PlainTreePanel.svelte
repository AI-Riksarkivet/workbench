<script module lang="ts">
	/** The treemap's layout and drill, kept across the dock remounting the panel, and started afresh for
	 *  another set-up. */
	const kept = $state<{ key: string; view: 'drill' | 'nested' | 'flow'; drill: string[] }>({
		key: '',
		view: 'drill',
		drill: [],
	});
</script>

<script lang="ts">
	/**
	 * The Tree of a table nobody stamped, from the columns a person picked (`#lib/plain/setup.ts`): each row
	 * under the row its parent column names, or at the place its path column spells. Until it is set up, the
	 * panel is its set-up form, which shows the tree's orphans, cycles and size before it is drawn.
	 *
	 * The hierarchy is drawn by the stamped tree's treemap (`#lib/topics/topic-treemap.svelte`), its largest
	 * branches kept and the rest folded into "more"; choosing a node lists, in the Rows panel, the rows at or
	 * below it (its own rows and every descendant's, the rows its size counts), and choosing its
	 * "(itself)" leaf the rows at it alone, read from the node's own door by its key.
	 */
	import { observeSize } from '#lib/element-size.ts';
	import { Loader2, Settings2 } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { derivedTree, tableProfile } from '#lib/api/derived.api.ts';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import { failureText } from '#lib/failure.ts';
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
	import FilterChip from '#lib/dock/FilterChip.svelte';
	import PanelHelp from '#lib/dock/PanelHelp.svelte';
	import TreeCrumbs from '#lib/topics/TreeCrumbs.svelte';
	import TreeModes from '#lib/topics/TreeModes.svelte';
	import FitItem from '#lib/dock/FitItem.svelte';
	import { FitState } from '#lib/dock/fit.svelte.ts';
	import { treeCount, treePath } from '#lib/topics/tree-view.ts';
	import { plain } from '#lib/plain/plain.svelte.ts';
	import type { TreeSetup } from '#lib/api/setups.ts';
	import { missingColumns } from '#lib/plain/setup.ts';
	import LoadFailure from '#lib/shell/load-failure.svelte';
	import TopicTreemap from '#lib/topics/topic-treemap.svelte';
	import RowsPanel from './RowsPanel.svelte';

	const facts = $derived(plain.facts);
	const table = $derived(plain.table);
	const info = $derived(facts && table ? (facts.tables[table] ?? null) : null);
	const setup = $derived(plain.setups.tree);
	const missing = $derived(
		setup && info
			? missingColumns(
					setup,
					info.columns.map((c) => c.name),
				)
			: [],
	);
	const args = $derived(
		facts && table && info ? { dataset: facts.id, table, version: info.version } : null,
	);
	const editing = $derived(plain.editing.tree || setup === undefined);
	const profile = $derived(args && editing ? tableProfile(args) : null);
	const read = $derived(
		args && setup && !editing && missing.length === 0 ? derivedTree({ ...args, setup }) : null,
	);
	const tree = $derived(read?.current ?? null);
	const key = $derived(
		args && setup ? `${args.dataset}\u0000${args.table}\u0000${JSON.stringify(setup)}` : '',
	);
	const chosen = $derived(plain.node?.of === 'tree' ? plain.node : null);
	/** How far the toolbar gave way: the More menu draws the layouts it folded. */
	const fit = new FitState();

	/** The drill and layout of this set-up's treemap; another set-up's start at the root. */
	const view = $derived(kept.key === key ? kept.view : 'drill');
	const drill = $derived(kept.key === key ? kept.drill : []);
	function keep(change: Partial<{ view: typeof kept.view; drill: string[] }>): void {
		if (kept.key !== key) {
			kept.view = 'drill';
			kept.drill = [];
			kept.key = key;
		}
		Object.assign(kept, change);
	}

	function choose(name: string, id: string | undefined): void {
		if (id === undefined) return;
		plain.pickNode('tree', id, name);
		if (dockControl.maximized !== 'tree') dockControl.reveal('results');
	}

	let width = $state(0);
	/** Maximized, the panel lists the node's rows itself, as a page of its own would. */
	const maximized = $derived(dockControl.maximized === 'tree');
	/** The panel's own width: the rows stand beside it only where both fit. */
	let panelWidth = $state(0);
	const beside = $derived(maximized && panelWidth >= 768);
	const n = (v: number): string => v.toLocaleString();

	/** What the tree holds and what the level shown counts; what its build left out, the read's own bound last; and
	 *  where it put the rows whose parent is not among them, which is a note, not something left out. */
	const footer = $derived.by((): FooterFields | undefined => {
		if (!tree) return undefined;
		const d = tree.diagnostics;
		const level = treePath(tree.hierarchy, drill).at(-1) ?? tree.hierarchy;
		const count = treeCount(level, '', true).shown;
		const unit = setup?.size ?? 'rows';
		const counts = unit === 'rows' ? counted(count, 'row') : `${n(count)} ${unit}`;
		const left = [
			...(d.cycles > 0 ? [`${counted(d.cycles, 'row')} on a cycle, left out`] : []),
			...(d.cut_nodes > 0 ? [`${counted(d.cut_nodes, 'node')} folded into “more”`] : []),
			...(d.dropped_sizes > 0
				? [`${counted(d.dropped_sizes, 'row')} left out: their size is no finite number`]
				: []),
			...(d.clipped > 0 ? [`${counted(d.clipped, 'long value')} cut`] : []),
		];
		return {
			shown: `${counted(d.nodes, 'node')}, ${counted(d.depth, 'level')} · ${counts}`,
			cut: bothCuts(notesCut(left), extentCut(d.extent)),
			notes: d.orphans > 0 ? [`${counted(d.orphans, 'orphan')} at the top`] : [],
			ms: read?.ms ?? null,
		};
	});
</script>

{#snippet scope()}
	{#if tree}
		<TreeCrumbs
			hierarchy={tree.hierarchy}
			noiseLabel=""
			chosen={!!chosen}
			bind:drill={() => drill, (v) => keep({ drill: v })}
			onShowResults={(name, node) => choose(name, node.id)}
		/>
	{/if}
{/snippet}

{#snippet modes()}
	<FitItem id="tree-layout" steps="icon:1,more:4">
		<TreeModes bind:view={() => view, (v) => keep({ view: v })} />
	</FitItem>
{/snippet}

{#snippet filters()}
	{#if chosen}
		<FitItem id="tree-node" steps="truncate:5:72">
			<FilterChip
				label={chosen.name}
				title="Node: {chosen.name}"
				clear="Clear the node {chosen.name}"
				onclear={() => plain.reset()}
			/>
		</FitItem>
	{/if}
{/snippet}

{#snippet more()}
	{#if fit.stage('tree-layout') >= 2}
		<div class="px-1 py-1"><TreeModes bind:view={() => view, (v) => keep({ view: v })} /></div>
	{/if}
	<Button variant="ghost" size="xs" onclick={() => plain.edit('tree')}>
		<Settings2 /> Change set-up…
	</Button>
	<PanelHelp
		title="How to read the tree"
		items={[
			'A cell’s area is what its rows count, by the size the set-up names, else one a row.',
			'Click a branch to go into it, and a step of the path above to come back up.',
			'Click a node with nothing under it, or Show results, to list its rows in Rows; “(itself)” lists the rows at a node alone.',
		]}
	/>
{/snippet}

<PanelFrame
	{fit}
	name="Tree"
	scope={tree ? scope : undefined}
	filters={tree && chosen ? filters : undefined}
	modes={tree ? modes : undefined}
	more={tree ? more : undefined}
	{footer}
>
	<div class="flex h-full min-h-0 flex-col" {@attach observeSize((w) => (panelWidth = w))}>
		{#if !args}
			<NoTable />
		{:else if editing}
			<div class="min-h-0 flex-1 overflow-auto">
				{#if profile?.error && !profile.current}
					<div class="grid h-full place-items-center">
						<LoadFailure
							what="The table's columns could not be read."
							detail={failureText(profile.error)}
							onretry={() => void profile.refresh()}
						/>
					</div>
				{:else if !profile?.current}
					<p class="text-muted-foreground p-6 text-center text-sm" role="status">
						Reading a sample of the table to suggest columns…
					</p>
				{:else}
					<SetupForm
						panel="tree"
						dataset={args.dataset}
						profile={profile.current}
						current={setup}
						onconfirm={(next) => plain.setUp('tree', next as TreeSetup)}
						oncancel={setup ? () => plain.edit('tree', false) : undefined}
					/>
				{/if}
			</div>
		{:else if missing.length > 0}
			<div class="m-auto flex max-w-sm flex-col items-center gap-2 p-6 text-center" role="alert">
				<p class="text-sm font-medium">This tree cannot be drawn</p>
				<p class="text-muted-foreground text-xs">
					Its set-up names {missing.length === 1 ? 'a column' : 'columns'} the table no longer holds:
					<span class="text-foreground font-mono">{missing.join(', ')}</span>.
				</p>
				<Button size="sm" onclick={() => plain.edit('tree')}>Set up again</Button>
			</div>
		{:else if read?.error && !tree}
			<div class="grid h-full place-items-center">
				<LoadFailure
					what="The tree could not be drawn."
					detail={failureText(read.error)}
					onretry={() => void read.refresh()}
				/>
			</div>
		{:else if !tree}
			<p class="text-muted-foreground m-auto flex items-center gap-2 text-sm" role="status">
				<Loader2 class="size-4 animate-spin" /> Nesting the rows…
			</p>
		{:else}
			<div class="flex min-h-0 flex-1">
				<div class="relative min-h-0 min-w-0 flex-1" {@attach observeSize((w) => (width = w))}>
					{#if width > 0}
						<TopicTreemap
							hierarchy={tree.hierarchy}
							noiseLabel=""
							count={setup?.size
								? (n: number) => `${n.toLocaleString()} ${setup.size}`
								: (n: number) => counted(n, 'row')}
							onShowResults={(name, node) => choose(name, node.id)}
							{view}
							showNoise={true}
							bind:drill={() => drill, (v) => keep({ drill: v })}
						/>
					{/if}
				</div>
				{#if beside}
					<!-- Maximized, the tree stands in for its page: the rows under the chosen node, beside it. -->
					<div class="border-border w-[28rem] max-w-[45%] shrink-0 border-l"><RowsPanel /></div>
				{/if}
			</div>
		{/if}
	</div>
</PanelFrame>
