<script lang="ts">
	/**
	 * The dataset page's dock: `horizon-layout` over the workbench's panels, with the controls the library
	 * leaves to its host — close a tab, open a closed panel, maximize and restore, pop out.
	 *
	 * The inspector (the Player, Row and Similar panels, `layout.ts`) opens on the right when something is selected
	 * (`dockControl.inspect`) and has a close button of its own in its group's controls. It is put away once nothing is
	 * selected any more (`selected`); closed or put away, it is opened again where it stood. Opening or closing it
	 * leaves the reader where they were in every other panel (`panel-place.ts`).
	 *
	 * Every panel the workbench has is reached from the one "open a panel" menu on each group, and from
	 * the sidebar's rows of the dataset, which bring it in front as that menu does (`dockControl.reveal`). The
	 * dataset's description is the Schema panel's. Sending to a project is no menu item: it is the footer's action of each
	 * panel that lists or selects items (`PanelFrame.svelte`).
	 *
	 * The whole arrangement is the one bound `layout` value; every control here writes a new value
	 * through `layout.ts`, and the library validates each against `views` before it draws it.
	 *
	 * THE PANEL RULE: the library renders only the active tab of a group and remounts a panel when it
	 * is moved, maximized or popped out, so a panel holds nothing in component state that must survive
	 * that. Its data lives in a module or a shared read instance (`#lib/explore/explore.svelte.ts`, the shared reads of `#lib/api`);
	 * scroll position is lost and that is accepted.
	 */
	import { HorizonLayout, type Id, type LayoutConfig, type View } from 'horizon-layout';
	import { onMount, tick, untrack } from 'svelte';
	import { SvelteMap } from 'svelte/reactivity';
	import {
		Check,
		ExternalLink,
		Maximize2,
		Minimize2,
		PanelRightClose,
		Plus,
		X,
	} from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import * as DropdownMenu from '@ui-kit/core/dropdown-menu';
	import { GatedAction } from '@ui-kit/core/gated-action';
	import { observeSize } from '#lib/element-size.ts';
	import type { PanelGates } from '#lib/explore/pane-capabilities.ts';
	import { dockControl } from './dock-control.svelte.ts';
	import { hiddenUntilStyled } from './popout-styles.ts';
	import AtlasPanel from './panels/AtlasPanel.svelte';
	import GraphPanel from './panels/GraphPanel.svelte';
	import NeighboursPanel from './panels/NeighboursPanel.svelte';
	import PlainAtlasPanel from './panels/PlainAtlasPanel.svelte';
	import PlainGraphPanel from './panels/PlainGraphPanel.svelte';
	import PlainTreePanel from './panels/PlainTreePanel.svelte';
	import PlayerPanel from './panels/PlayerPanel.svelte';
	import { plain as plainTable } from '#lib/plain/plain.svelte.ts';
	import ResultsPanel from './panels/ResultsPanel.svelte';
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
		closedPanels,
		dockBack,
		inspect,
		isPanelId,
		maximizePanel,
		panelGroups,
		panelTitle,
		popOut,
		putAway,
		shownPanels,
		unmaximized,
		type Arranged,
		type DatasetKind,
		type PanelId,
	} from './layout.ts';
	import { PANEL_ICONS } from './panel-icons.ts';
	import { PanelPlaces } from './panel-place.ts';
	import type { DockViews } from './views.svelte.ts';

	/**
	 * `dataset`: its id, which its schema is read by and its reads are listed of. `kind`: what the dataset holds, which
	 * the inspector's tabs and width are fitted to. `plain`: it carries no workbench descriptor, so its results are the
	 * plain table's rows (`#lib/plain/plain.svelte.ts`), and its Atlas, Graph and Tree are the person's to set up from
	 * the table's columns: the menu offers one not yet set up as "Set up…".
	 * `gates`: which panels the dataset can feed (`pane-capabilities`); one it cannot is listed in the menu
	 * disabled with its reason, and shows that reason inside where a saved view or a link opened it.
	 * `home`: while any panel is popped out, the arrangement with every one of them docked (`layout.ts`), which their
	 * return and what the page stores are made from; null while none is.
	 * `place`: where the inspector stood when it left the dock, which it opens at again; null while it is in it.
	 * `selected`: whether something is selected for it to show.
	 * `savedViews`: the dataset's, whose queries the Query panel lists.
	 */
	let {
		layout = $bindable(),
		home = $bindable(null),
		place = $bindable(null),
		selected,
		dataset,
		facts,
		kind,
		gates,
		savedViews,
	}: {
		layout: LayoutConfig;
		home?: LayoutConfig | null;
		place?: Arranged['place'];
		selected: boolean;
		dataset: string;
		facts: DatasetFacts | null;
		kind: DatasetKind;
		gates: PanelGates;
		savedViews: DockViews;
	} = $props();

	const plain = $derived(kind === 'plain');
	const titleOf = (id: Id): string => panelTitle(id, plain);

	const closed = $derived(closedPanels(layout));
	/** A plain table's view that is not set up yet: its menu item reads "Set up…". */
	const needsSetup = (id: PanelId): boolean =>
		plain &&
		(id === 'atlas' || id === 'graph' || id === 'tree') &&
		plainTable.setups[id] === undefined;
	/** Unique per dock, so two docks never share a reason's id. */
	const menuId = $props.id();
	const maximized = $derived(layout.maximizedView);

	/** The dock's frame, where the panels shown in this window are. */
	let frame = $state<HTMLElement | undefined>();

	const arranged = (): Arranged => ({ layout, home, place });

	function arrange(next: Arranged): void {
		({ layout, home, place } = next);
	}

	const places = new PanelPlaces();

	/** Show `next`, the reader left where they are in every panel it does not close. */
	async function change(next: Arranged): Promise<void> {
		if (next.layout === layout) return;
		if (frame) places.note(frame);
		arrange(next);
		await tick();
		if (frame) places.giveBack(frame, closed);
	}

	/** Where what held the focus is gone, or under a maximized panel, give it to `id`'s panel. */
	function land(id: Id): void {
		if (document.activeElement !== document.body) return;
		const panel = (which: string): HTMLElement | null | undefined =>
			frame?.querySelector<HTMLElement>(which);
		const to = panel(`[data-dock-panel="${id}"]`) ?? panel('[data-dock-panel]');
		to?.focus({ preventScroll: true });
	}

	/** Take panels out of the dock (`next`); the focus one of them held goes to the panel that lists what was open. */
	async function takeOut(next: Arranged): Promise<void> {
		if (next.layout === layout) return;
		await change(next);
		land('results');
	}

	const close = (ids: readonly Id[]): Promise<void> =>
		takeOut(closePanels(arranged(), ids, { kind, gates }));

	/** Something was selected: the inspector shows it, and the focus stays on what was selected, where that is drawn. */
	async function inspectSelected(): Promise<void> {
		const held = document.activeElement !== document.body;
		await change(inspect(arranged(), { kind, gates }));
		if (held) land('results');
	}

	// The item closed, or gone with the table it was a row of.
	// svelte-ignore state_referenced_locally
	let was = selected;
	$effect(() => {
		if (was && !selected) untrack(() => void takeOut(putAway(arranged())));
		was = selected;
	});

	/** Bring `id` in front, open or closed, asked for from the group holding `beside` (`bring`). */
	function reveal(id: PanelId, beside?: Id): void {
		arrange(bring(arranged(), id, { kind, gates }, beside));
	}

	async function maximize(id: Id): Promise<void> {
		await change({ ...arranged(), layout: maximizePanel(layout, id) });
		land(id);
	}

	/** What the panel menu's chosen item does, done once the menu has closed (`settleChosen`). */
	let chosen: (() => void) | null = null;
	function settleChosen(): void {
		const act = chosen;
		chosen = null;
		act?.();
	}

	const shown = $derived(new Set(shownPanels(layout)));

	/** Scroll each group's strip, where it has more tabs than room, to the one in front. */
	function showFrontTabs(): void {
		const tabs = frame?.querySelectorAll<HTMLElement>('.horizon-layout-tabgroup__tab--active');
		for (const tab of tabs ?? []) {
			const strip = tab.parentElement;
			if (strip === null) continue;
			const [at, room] = [tab.getBoundingClientRect(), strip.getBoundingClientRect()];
			if (at.left < room.left) strip.scrollLeft -= room.left - at.left;
			else if (at.right > room.right) strip.scrollLeft += at.right - room.right;
		}
	}
	// The library does so only when the strip itself takes the focus, so a panel asked for from the sidebar would open
	// under a hidden tab. It draws a changed layout in an effect of its own, after this one: hence the tick. A dock made
	// narrower, by its window or by the sidebar, hides the tab as well (`dock-frame`).
	$effect(() => {
		void shown;
		void tick().then(showFrontTabs);
	});

	// The panels ask the dock to bring another in front (`dock-control.svelte.ts`) while it is mounted.
	/** Bring `id` in front and give it the focus, once it is drawn: what a sidebar row does. */
	async function focusPanel(id: PanelId): Promise<void> {
		reveal(id);
		await tick();
		frame?.querySelector<HTMLElement>(`[data-dock-panel="${id}"]`)?.focus();
	}

	onMount(() =>
		dockControl.attach({
			reveal: (id) => reveal(id),
			inspect: () => void inspectSelected(),
			focus: (id) => void focusPanel(id),
			maximize: (id) => void (id === null ? restore() : maximize(id)),
			maximized: () => layout.maximizedView,
		}),
	);

	async function restore(): Promise<void> {
		const was = layout.maximizedView;
		if (was === undefined) return;
		await change({ ...arranged(), layout: unmaximized(layout) });
		land(was);
	}

	// Top-level snippets, so the script can hand them to the library. One map for the dock's life:
	// the library re-validates the layout whenever `views` changes.
	const views = new SvelteMap<Id, View>([
		['results', { title: titleOf('results'), snippet: results, tabControls: [closeTab] }],
		['player', { title: titleOf('player'), snippet: player, tabControls: [closeTab] }],
		['row', { title: titleOf('row'), snippet: row, tabControls: [closeTab] }],
		['neighbours', { title: titleOf('neighbours'), snippet: near, tabControls: [closeTab] }],
		['atlas', { title: titleOf('atlas'), snippet: atlas, tabControls: [closeTab] }],
		['graph', { title: titleOf('graph'), snippet: graph, tabControls: [closeTab] }],
		['tree', { title: titleOf('tree'), snippet: tree, tabControls: [closeTab] }],
		['query', { title: titleOf('query'), snippet: query, tabControls: [closeTab] }],
		['schema', { title: titleOf('schema'), snippet: schema, tabControls: [closeTab] }],
		['reads', { title: titleOf('reads'), snippet: reads, tabControls: [closeTab] }],
	]);

	function popOutPanel(id: Id): void {
		arrange(popOut(arranged(), id));
	}

	/** A closed popout window, or one the browser kept blocking, returns its panel to where it stands in the dock's home
	 *  (`dockBack`) and gives it the focus, as a sidebar row does: the control that popped it out, or the window that
	 *  held it, has it no more. */
	function returnFromPopout(id: Id): void {
		if (!isPanelId(id)) return;
		arrange(dockBack(arranged(), id));
		void focusPanel(id);
	}
</script>

{#snippet results()}
	<div class="dock-panel" tabindex="-1" data-dock-panel="results" {@attach hiddenUntilStyled}>
		{#if plain}<RowsPanel />{:else}<ResultsPanel />{/if}
	</div>
{/snippet}
{#snippet player()}
	<div class="dock-panel" tabindex="-1" data-dock-panel="player" {@attach hiddenUntilStyled}>
		{#if gates.player !== null}
			<UnavailablePanel title={titleOf('player')} reason={gates.player} />
		{:else}
			<PlayerPanel />
		{/if}
	</div>
{/snippet}
{#snippet row()}
	<div class="dock-panel" tabindex="-1" data-dock-panel="row" {@attach hiddenUntilStyled}>
		<RowPanel {plain} />
	</div>
{/snippet}
{#snippet near()}
	<div class="dock-panel" tabindex="-1" data-dock-panel="neighbours" {@attach hiddenUntilStyled}>
		{#if gates.neighbours !== null}
			<UnavailablePanel title={titleOf('neighbours')} reason={gates.neighbours} />
		{:else}
			<NeighboursPanel />
		{/if}
	</div>
{/snippet}
{#snippet atlas()}
	<div class="dock-panel" tabindex="-1" data-dock-panel="atlas" {@attach hiddenUntilStyled}>
		{#if gates.atlas !== null}
			<UnavailablePanel title={titleOf('atlas')} reason={gates.atlas} />
		{:else if plain}
			<PlainAtlasPanel />
		{:else}
			<AtlasPanel />
		{/if}
	</div>
{/snippet}
{#snippet graph()}
	<div class="dock-panel" tabindex="-1" data-dock-panel="graph" {@attach hiddenUntilStyled}>
		{#if gates.graph !== null}
			<UnavailablePanel title={titleOf('graph')} reason={gates.graph} />
		{:else if plain}
			<PlainGraphPanel />
		{:else}
			<GraphPanel />
		{/if}
	</div>
{/snippet}
{#snippet tree()}
	<div class="dock-panel" tabindex="-1" data-dock-panel="tree" {@attach hiddenUntilStyled}>
		{#if gates.tree !== null}
			<UnavailablePanel title={titleOf('tree')} reason={gates.tree} />
		{:else if plain}
			<PlainTreePanel />
		{:else}
			<TreePanel />
		{/if}
	</div>
{/snippet}

{#snippet query()}
	<div class="dock-panel" tabindex="-1" data-dock-panel="query" {@attach hiddenUntilStyled}>
		{#if gates.query !== null}
			<UnavailablePanel title={titleOf('query')} reason={gates.query} />
		{:else}
			<QueryPanel views={savedViews} />
		{/if}
	</div>
{/snippet}
{#snippet schema()}
	<div class="dock-panel" tabindex="-1" data-dock-panel="schema" {@attach hiddenUntilStyled}>
		<SchemaPanel {dataset} {plain} {facts} />
	</div>
{/snippet}
{#snippet reads()}
	<div class="dock-panel" tabindex="-1" data-dock-panel="reads" {@attach hiddenUntilStyled}>
		<ReadsPanel {dataset} />
	</div>
{/snippet}

{#snippet closeTab(id: Id)}
	<button
		type="button"
		class="dock-tab-close"
		aria-label="Close {titleOf(id)}"
		title="Close {titleOf(id)}"
		onclick={(e) => {
			e.stopPropagation();
			void close([id]);
		}}
	>
		<X class="size-3" />
	</button>
{/snippet}

{#snippet panelPicker(beside?: Id)}
	<!-- Every panel is listed: an open one is brought in front, a closed one opens beside the panel whose
	     control was used, or in its own place (`bring`), and one the dataset cannot feed is listed disabled with its reason. -->
	<!-- The layout changes once the menu has finished closing: changed while it closes, the group holding the
	     menu re-renders under it, and its dismissible layer reads its state after the menu was destroyed. -->
	<DropdownMenu.Root onOpenChangeComplete={(isOpen) => isOpen || settleChosen()}>
		<DropdownMenu.Trigger>
			{#snippet child({ props })}
				<Button
					{...props}
					variant="ghost"
					size="icon-xs"
					aria-label="Open a panel"
					title="Open a panel"
				>
					<Plus />
				</Button>
			{/snippet}
		</DropdownMenu.Trigger>
		<DropdownMenu.Content class="w-88" align="end">
			{#each panelGroups(plain) as { title, panels } (title)}
				<DropdownMenu.Group aria-label={title}>
					<DropdownMenu.Label>{title}</DropdownMenu.Label>
					{#each panels as panel (panel.id)}
						{@const why = gates[panel.id]}
						{@const Icon = PANEL_ICONS[panel.id]}
						<!-- Named for the panel alone, and described by how it stands and what it is for, or by why the dataset cannot
						     feed it: such a one is reached by the arrows like the rest and does nothing when chosen. Its own element
						     (`child`), so `aria-disabled` is set after the menu's props and not under them. -->
						<DropdownMenu.Item
							class={['items-start', why !== null && 'cursor-not-allowed']}
							closeOnSelect={why === null}
							onSelect={(event) => {
								if (why === null) chosen = () => reveal(panel.id, beside);
								else event.preventDefault();
							}}
						>
							{#snippet child({ props })}
								<div
									{...props}
									aria-label={panel.title}
									aria-disabled={why === null ? undefined : 'true'}
									aria-describedby="{why === null
										? `how-${menuId}-${panel.id} `
										: ''}why-{menuId}-{panel.id}"
								>
									<Icon class="text-muted-foreground mt-0.5" />
									<span class="min-w-0 flex-1">
										<span class="flex items-center gap-2">
											<span class={[why !== null && 'text-muted-foreground']}>{panel.title}</span>
											<span
												id="how-{menuId}-{panel.id}"
												class="text-muted-foreground ms-auto flex items-center gap-1 text-xs"
											>
												{#if why !== null}
													Not available
												{:else if needsSetup(panel.id)}
													Set up…
												{:else if !closed.includes(panel.id)}
													<Check class="size-3!" />{shown.has(panel.id) ? 'shown' : 'open'}
												{/if}
											</span>
										</span>
										<span
											id="why-{menuId}-{panel.id}"
											class="text-muted-foreground block text-xs first-letter:uppercase"
											>{why ?? panel.about}</span
										>
									</span>
								</div>
							{/snippet}
						</DropdownMenu.Item>
					{/each}
				</DropdownMenu.Group>
			{/each}
		</DropdownMenu.Content>
	</DropdownMenu.Root>
{/snippet}

{#snippet groupActions(active: Id)}
	<div class="flex items-center gap-0.5">
		{@render panelPicker(active)}
		<Button
			variant="ghost"
			size="icon-xs"
			aria-label="Maximize {titleOf(active)}"
			title="Maximize {titleOf(active)}"
			onclick={() => maximize(active)}
		>
			<Maximize2 />
		</Button>
		<Button
			variant="ghost"
			size="icon-xs"
			aria-label="Pop out {titleOf(active)}"
			title="Pop out {titleOf(active)} into its own window"
			onclick={() => popOutPanel(active)}
		>
			<ExternalLink />
		</Button>
		{#if INSPECTOR.some((id) => id === active)}
			<Button
				variant="ghost"
				size="icon-xs"
				aria-label="Close the inspector"
				title="Close the inspector: it opens again on your next selection"
				onclick={() => void close(INSPECTOR)}
			>
				<PanelRightClose />
			</Button>
		{/if}
	</div>
{/snippet}

{#if maximized}
	<div class="dock-maximized-bar">
		<span class="text-sm font-medium">{titleOf(maximized)}</span>
		<Button variant="ghost" size="xs" onclick={restore}>
			<Minimize2 /> Restore
		</Button>
	</div>
{/if}

<div class="dock-frame" bind:this={frame} {@attach observeSize(showFrontTabs)}>
	<!-- Mounted whenever the dock is: the library owns the popout windows and closes every one of them
	     when it unmounts, so an empty dock with panels in their own windows must keep it. -->
	<HorizonLayout
		bind:config={layout}
		{views}
		tabgroupControls={[groupActions]}
		onPopoutClose={returnFromPopout}
		onPopoutBlocked={returnFromPopout}
	/>
	{#if !layout.root && !maximized}
		<div class="dock-empty">
			<p class="text-muted-foreground text-sm">
				{layout.popouts?.length ? 'Every open panel is in its own window.' : 'No panel is open.'}
			</p>
			<div class="flex gap-2">
				{#each closed as id (id)}
					<GatedAction
						allowed={gates[id] === null}
						action="Open {titleOf(id)}"
						reason={gates[id] ?? ''}
					>
						<Button variant="secondary" size="sm" onclick={() => reveal(id)}>
							<Plus />
							{titleOf(id)}
						</Button>
					</GatedAction>
				{/each}
			</div>
		</div>
	{/if}
</div>

<style>
	.dock-frame {
		position: relative;
		display: flex;
		flex: 1 1 0;
		min-height: 0;
		min-width: 0;
	}
	.dock-panel {
		height: 100%;
		width: 100%;
		overflow: auto;
		/* No stop of the Tab key: it holds the focus only between two of its own, and the tab in front says which it is. */
		outline: none;
	}
	.dock-maximized-bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
		padding: 0.25rem 0.5rem 0;
		background: var(--background);
	}
	/* Over the empty layout, which stays mounted for its popout windows. */
	.dock-empty {
		position: absolute;
		inset: 0;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 0.75rem;
	}
	.dock-tab-close {
		display: inline-grid;
		place-items: center;
		width: 1rem;
		height: 1rem;
		border: none;
		border-radius: calc(var(--radius) * 0.5);
		background: transparent;
		color: inherit;
		opacity: 0.6;
		cursor: pointer;
	}
	.dock-tab-close:hover,
	.dock-tab-close:focus-visible {
		opacity: 1;
		background: var(--accent);
	}
</style>
