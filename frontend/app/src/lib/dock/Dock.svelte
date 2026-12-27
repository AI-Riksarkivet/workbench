<script lang="ts">
	/**
	 * The dataset page's dock: the design system's (`@ui-kit/core/dock`) over the workbench's panels, with what is this
	 * page's own: which panel the dataset can feed, where a view opens (`bring`, `layout.ts`), and the inspector.
	 *
	 * The inspector (the Player, Row and Similar panels) opens on the right when something is selected
	 * (`dockControl.inspect`) and has a close button of its own in its group's controls. It is put away once nothing is
	 * selected any more (`selected`); closed or put away, it is opened again where it stood.
	 *
	 * Every panel the workbench has is reached from the dock's menu, and from the sidebar's rows of the dataset, which
	 * bring it in front as that menu does (`dockControl.focus`). The dataset's description is the Schema panel's. Sending to
	 * a project is no menu item: it is the footer's action of each panel that lists or selects items (`PanelFrame.svelte`).
	 *
	 * THE PANEL RULE: the library renders only the active tab of a group and remounts a panel when it
	 * is moved, maximized or popped out, so a panel holds nothing in component state that must survive
	 * that. Its data lives in a module or a shared read instance (`#lib/explore/explore.svelte.ts`, the shared reads of `#lib/api`).
	 */
	import { onMount, untrack, type Snippet } from 'svelte';
	import { PanelRightClose } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { Dock, type DockHandle, type DockPanel } from '@ui-kit/core/dock';
	import { goto } from '$app/navigation';
	import { labels } from '#lib/explore/labels.svelte.ts';
	import type { PanelGates } from '#lib/explore/pane-capabilities.ts';
	import { dockControl } from './dock-control.svelte.ts';
	import AtlasPanel from './panels/AtlasPanel.svelte';
	import GraphPanel from './panels/GraphPanel.svelte';
	import NeighboursPanel from './panels/NeighboursPanel.svelte';
	import PlainAtlasPanel from './panels/PlainAtlasPanel.svelte';
	import PlainGraphPanel from './panels/PlainGraphPanel.svelte';
	import PlainTreePanel from './panels/PlainTreePanel.svelte';
	import PlayerPanel from './panels/PlayerPanel.svelte';
	import { plain as plainTable } from '#lib/plain/plain.svelte.ts';
	import ResultsPanel from './panels/ResultsPanel.svelte';
	import type { DatasetView } from '@workbench/explorer-api/descriptor';
	import QueryPanel from './panels/QueryPanel.svelte';
	import ReadsPanel from './panels/ReadsPanel.svelte';
	import RowPanel from './panels/RowPanel.svelte';
	import RowsPanel from './panels/RowsPanel.svelte';
	import type { DatasetFacts } from '#lib/api/datasets.api.ts';
	import SchemaPanel from './panels/SchemaPanel.svelte';
	import TreePanel from './panels/TreePanel.svelte';
	import UnavailablePanel from './panels/UnavailablePanel.svelte';
	import {
		INSPECTOR,
		bring,
		closePanels,
		inspect,
		isInspector,
		isPanelId,
		panelGroups,
		panelTitle,
		putAway,
		type Arranged,
		type DatasetKind,
		type PanelId,
	} from './layout.ts';
	import { PANEL_ICONS } from './panel-icons.ts';
	import type { DockViews } from './views.svelte.ts';

	/**
	 * `dataset`: its id, which its schema is read by and its reads are listed of. `kind`: what the dataset holds, which
	 * the inspector's tabs and width are fitted to. `plain`: it carries no workbench descriptor, so its results are the
	 * plain table's rows (`#lib/plain/plain.svelte.ts`), and its Atlas, Graph and Tree are the person's to set up from
	 * the table's columns: the menu offers one not yet set up as "Set up…".
	 * `gates`: which panels the dataset can feed (`pane-capabilities`); one it cannot is listed in the menu
	 * disabled with its reason, and shows that reason inside where a saved view or a link opened it.
	 * `arranged`: the arrangement, with where the inspector stood when it left the dock (`layout.ts`).
	 * `selected`: whether something is selected for the inspector to show.
	 * `savedViews`: the dataset's, whose queries the Query panel lists. `view`: its description, where it has one, by which
	 * that panel knows an answer's items.
	 */
	let {
		arranged = $bindable(),
		selected,
		dataset,
		facts,
		kind,
		gates,
		savedViews,
		view,
	}: {
		arranged: Arranged;
		selected: boolean;
		dataset: string;
		facts: DatasetFacts | null;
		kind: DatasetKind;
		gates: PanelGates;
		savedViews: DockViews;
		view: DatasetView | null;
	} = $props();

	const plain = $derived(kind === 'plain');
	const fit = $derived({ kind, gates, labelled: labels.shown(dataset).length > 0 });
	const titleOf = (id: PanelId): string => panelTitle(id, plain);

	/** A plain table's view that is not set up yet. */
	const needsSetup = (id: PanelId): boolean =>
		plain &&
		(id === 'atlas' || id === 'graph' || id === 'tree') &&
		plainTable.setups[id] === undefined;

	const CONTENT: Readonly<Record<PanelId, Snippet>> = {
		results,
		atlas,
		graph,
		tree,
		player,
		row,
		neighbours,
		query,
		schema,
		reads,
	};

	const panels: DockPanel[] = $derived(
		panelGroups(plain).flatMap((group) =>
			group.panels.map((panel) => ({
				...panel,
				group: group.title,
				icon: PANEL_ICONS[panel.id],
				unavailable: gates[panel.id],
				note: needsSetup(panel.id) ? 'Set up…' : null,
				content: CONTENT[panel.id],
			})),
		),
	);

	let dock = $state<DockHandle<Arranged>>();

	/** The panel that lists what is open, which takes the focus one taken out of the dock held. */
	const MAIN: PanelId = 'results';

	const bringPanel = (at: Arranged, id: string, beside?: string): Arranged =>
		isPanelId(id) ? bring(at, id, fit, beside) : at;
	const close = (at: Arranged, ids: readonly string[]): Arranged => closePanels(at, ids, fit);

	/** Open a link followed in a popped-out panel here, in the page. */
	function follow(href: string): void {
		// oxlint-disable-next-line svelte/no-navigation-without-resolve -- the link's own address, resolved where it was drawn
		void goto(href);
	}

	/** Something was selected: the inspector shows it, and the focus stays on what was selected, where that is drawn. */
	function inspectSelected(): void {
		const held = document.activeElement !== document.body;
		void dock?.arrange(inspect(arranged, fit), held ? MAIN : undefined);
	}

	// The item closed, or gone with the table it was a row of.
	// svelte-ignore state_referenced_locally
	let was = selected;
	$effect(() => {
		if (was && !selected) untrack(() => void dock?.arrange(putAway(arranged), MAIN));
		was = selected;
	});

	// The panels ask the dock to bring another in front (`dock-control.svelte.ts`) while it is mounted.
	onMount(() =>
		dockControl.attach({
			reveal: (id) => dock?.bring(id),
			inspect: inspectSelected,
			focus: (id) => void dock?.focus(id),
			maximize: (id) => void dock?.maximize(id),
			maximized: () => arranged.layout.maximizedView,
		}),
	);
</script>

{#snippet results()}
	{#if plain}<RowsPanel />{:else}<ResultsPanel />{/if}
{/snippet}
{#snippet player()}
	{#if gates.player !== null}
		<UnavailablePanel title={titleOf('player')} reason={gates.player} />
	{:else}
		<PlayerPanel />
	{/if}
{/snippet}
{#snippet row()}
	<RowPanel {plain} />
{/snippet}
{#snippet neighbours()}
	{#if gates.neighbours !== null}
		<UnavailablePanel title={titleOf('neighbours')} reason={gates.neighbours} />
	{:else}
		<NeighboursPanel />
	{/if}
{/snippet}
{#snippet atlas()}
	{#if gates.atlas !== null}
		<UnavailablePanel title={titleOf('atlas')} reason={gates.atlas} />
	{:else if plain}
		<PlainAtlasPanel />
	{:else}
		<AtlasPanel />
	{/if}
{/snippet}
{#snippet graph()}
	{#if gates.graph !== null}
		<UnavailablePanel title={titleOf('graph')} reason={gates.graph} />
	{:else if plain}
		<PlainGraphPanel />
	{:else}
		<GraphPanel />
	{/if}
{/snippet}
{#snippet tree()}
	{#if gates.tree !== null}
		<UnavailablePanel title={titleOf('tree')} reason={gates.tree} />
	{:else if plain}
		<PlainTreePanel />
	{:else}
		<TreePanel />
	{/if}
{/snippet}

{#snippet query()}
	{#if gates.query !== null}
		<UnavailablePanel title={titleOf('query')} reason={gates.query} />
	{:else}
		<QueryPanel views={savedViews} {view} />
	{/if}
{/snippet}
{#snippet schema()}
	<SchemaPanel {dataset} {plain} {facts} />
{/snippet}
{#snippet reads()}
	<ReadsPanel {dataset} />
{/snippet}

{#snippet closeInspector(active: string)}
	{#if isInspector(active)}
		<Button
			variant="ghost"
			size="icon-xs"
			aria-label="Close the inspector"
			title="Close the inspector: it opens again on your next selection"
			onclick={() => void dock?.arrange(close(arranged, INSPECTOR), MAIN)}
		>
			<PanelRightClose />
		</Button>
	{/if}
{/snippet}

<Dock
	bind:this={dock}
	bind:arranged
	{panels}
	bring={bringPanel}
	{close}
	main={MAIN}
	groupControls={closeInspector}
	onfollow={follow}
/>
