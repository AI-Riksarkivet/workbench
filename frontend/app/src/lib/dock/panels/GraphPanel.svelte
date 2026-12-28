<script lang="ts">
	/**
	 * The dataset's knowledge graph as a dock panel, with a search of its entities. Picking one opens its detail:
	 * properties, the passages that mention it (each opens in the Player panel at that moment) and the related and
	 * co-occurring entities. The graph grows and narrows by the reader's steps (`@workbench/graph`): a node
	 * expanded in place, a node's neighbours alone, the paths between two. Picking an entity also lists the rows that
	 * mention it in the Results panel, which the Atlas lights up (`#lib/graph/graph-explorer.svelte.ts`, which holds what
	 * must survive the dock remounting the panel). What none of these answers is asked in Cypher, in the Query panel.
	 *
	 * Narrow (the panel's own width, a container query), the detail stands under the graph and not beside it.
	 */
	import { untrack } from 'svelte';
	import { House, ScanSearch, SquareTerminal } from '@lucide/svelte';
	import FitItem from '#lib/dock/FitItem.svelte';
	import FitTip from '#lib/dock/FitTip.svelte';
	import { Button } from '@ui-kit/core';
	import { ChipButton } from '@ui-kit/core/chip';
	import { Input } from '@ui-kit/core/input';
	import { appearance } from '@ui-kit/core/appearance';
	import { graphStatus } from '#lib/api/graph.api.ts';
	import DrawnGraph from '#lib/graph/DrawnGraph.svelte';
	import { theirRows } from '#lib/graph/graph-rows.ts';
	import { GraphActs, GraphAside, GraphNeighbours, GraphPaths } from '@workbench/graph';
	import { told } from '@workbench/graph/words';
	import { drawnLabels } from '#lib/graph/graph-declared.ts';
	import { drawnWords, unshownCut } from '#lib/graph/graph-footer.ts';
	import { typeLook } from '#lib/graph/node-types.ts';
	import { graphExplorer as g } from '#lib/graph/graph-explorer.svelte.ts';
	import { cssOf } from '@workbench/gpu/categorical';
	import { consoles } from '#lib/query/query.svelte.ts';
	import { activeView } from '@workbench/explorer-api/descriptor';
	import ReadFailure from '#lib/dock/ReadFailure.svelte';
	import { explore } from '#lib/explore/explore.svelte.ts';
	import SearchRowsPanel from '#lib/explore/components/search-rows-panel.svelte';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import PanelHelp from '#lib/dock/PanelHelp.svelte';
	import { counted } from '#lib/words.ts';
	import { bothCuts, type FooterFields } from '#lib/dock/panel-footer.ts';

	// The dataset the graph's state is for (`graphExplorer.open`), not one a navigation is still loading.
	const dataset = $derived(g.dataset ?? '');
	const status = $derived(graphStatus(dataset));

	/** The graph the dataset's description states: what it is called by here. */
	const graph = activeView().graph;
	const labels = drawnLabels(graph);
	/** Whether its nodes are found in passages of the documents, which are what a node's mentions are. */
	const located = graph?.nodes.some((node) => node.passage !== null) ?? false;

	/** Write a query of the graph, in the panel that is for it. */
	function ask(): void {
		consoles.language = 'cypher';
		dockControl.focus('query');
	}

	/** Maximized, the panel stands in for the page it replaced and lists the entity's rows itself. */
	const maximized = $derived(dockControl.maximized === 'graph');

	/** The selection whose rows are listed, by its name: an entity, a path's two ends, an expansion's. */
	const picked = $derived(explore.mapSelection?.of === 'graph' ? explore.mapSelection.what : null);
	/** Whether those are the rows of the entity open, which its detail counts and names. */
	const own = $derived(
		g.listed !== null &&
			g.listed.what === picked &&
			g.listed.ids.length === 1 &&
			g.listed.ids[0] === g.selectedId,
	);

	/** Whether the rows stand beside the maximized graph, as they last did while the next are read. The entity's own only
	 *  where there are any: that it is found nowhere is said by its detail. */
	let stood = false;
	const listing = $derived.by((): boolean => {
		if (!maximized || picked === null) stood = false;
		else if (!explore.loadingHits)
			stood = !own || explore.hits.length > 0 || explore.error !== null;
		return stood;
	});

	/** The option the arrows have moved to; -1 is none. */
	let highlighted = $state(-1);

	/** The combobox's keys: the arrows move through the matches, Enter picks one, Escape closes the list. */
	function onSearchKey(event: KeyboardEvent): void {
		const count = g.matches.length;
		if (event.key === 'Escape') {
			if (g.dropdownOpen) event.preventDefault();
			g.dropdownOpen = false;
			highlighted = -1;
		} else if (event.key === 'ArrowDown' && count > 0) {
			event.preventDefault();
			g.dropdownOpen = true;
			highlighted = (highlighted + 1) % count;
		} else if (event.key === 'ArrowUp' && count > 0) {
			event.preventDefault();
			g.dropdownOpen = true;
			highlighted = highlighted <= 0 ? count - 1 : highlighted - 1;
		} else if (event.key === 'Enter' && g.dropdownOpen && highlighted >= 0) {
			event.preventDefault();
			const match = g.matches[highlighted];
			highlighted = -1;
			if (match) g.pickFound(match);
		}
	}

	/** Close the match list when focus leaves the search and its list, not when it moves into the list. */
	function onSearchFocusOut(event: FocusEvent): void {
		const next = event.relatedTarget;
		if (next instanceof Node && (event.currentTarget as HTMLElement).contains(next)) return;
		g.dropdownOpen = false;
	}

	/** The entities the one open relates to, each in its type's look, with what the relationships between the two say. */
	const related = $derived.by(() => {
		const self = g.detail?.entity?.name ?? '';
		return (g.detail?.neighbors ?? []).map((nb) => {
			const out = nb.direction === 'out';
			const [from, to] = out ? [self, nb.name] : [nb.name, self];
			return {
				id: nb.entity_id,
				name: nb.name,
				out,
				...told(nb.relation, nb.description, { from, to }),
				icon: typeLook(nb.entity_type).icon,
				color: cssOf(g.steps.types.colourOf(nb.entity_type, appearance.dark)),
			};
		});
	});

	/** Whether a passage has a moment to show: a page corpus's have none. */
	const timed = activeView().hasTime;

	const fmtTime = (s: number): string => {
		const m = Math.floor(s / 60);
		return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
	};

	// The subgraph is laid out once the status says the graph is built; a remount draws the one held.
	// Once per dataset (`ensureLoaded` is idempotent), and untracked: the load's own state must not ask for
	// another load, so a failed read waits for Try again.
	$effect(() => {
		if (status.current?.built) untrack(() => g.ensureLoaded());
	});

	const HELP = [
		`Each dot is an entity${labels.length === 1 ? '' : ` of one of its types (${labels.join(', ')})`}, and each line a relationship between two, as the dataset’s description states its graph.`,
		'An entity’s size is how many others it relates to here; its colour and icon are its type, named in the legend. Those that relate to none here are the small ones underneath.',
		'An arrow runs from the entity a relationship starts at to the one it names, thicker where it stands for several. Point at an entity, or zoom in, to read what each one says.',
		'Click a type in the legend to show it alone, and an entity to list the rows it is found in.',
		'Double-click an entity to add its neighbours around it, the most related first and at most 100; again takes them away.',
		'Right-click an entity for the rest: its neighbours alone, or the paths from it to another, which are numbered in order.',
		'Back, beside the zoom, shows what you had before: the entities drawn, the one open and its rows. Nothing here changes the data. Every act has a key while the graph has the focus: the sheet below lists them.',
		'Search an entity by its name, or pick one related to the one open, to centre the graph on it.',
		'Drag an entity to where you want it: those that relate to it alone come along. Drag beside one to move the whole graph, and scroll to zoom.',
		'One name can be several entities: read what each is found in to tell them apart.',
		'Ask in Cypher, in More, opens the Query panel, for a question this one has no act for.',
	];

	/** The entities and relationships drawn, what of the graph its build left out, and how long the read took. */
	const footer = $derived.by((): FooterFields => {
		// The failure stands in the panel in place of what was drawn.
		if (g.failure !== null) return { shown: null };
		const cut = status.current?.cut
			? {
					text: 'Not all of the graph was read',
					detail: `Not all of the graph was read: ${status.current.cut}.`,
				}
			: null;
		if (!status.current?.built || g.steps.shown.nodes.length === 0) return { shown: null, cut };
		return {
			shown: drawnWords(g.steps.shown.nodes.length, g.steps.relationships),
			cut: bothCuts(cut, unshownCut(g.steps.unshown)),
			ms: g.readMs,
		};
	});
</script>

{#snippet scope()}
	<FitItem id="graph-search" steps="truncate:6:80" class="w-48">
		<div class="relative w-full" onfocusout={onSearchFocusOut}>
			<!-- A combobox over its listbox (WAI-ARIA APG): the arrows move the option in view, Enter picks
	     it, Escape closes the list; focus stays in the box throughout. -->
			<Input
				size="xs"
				type="search"
				role="combobox"
				placeholder="Search entities…"
				aria-label="Search entities"
				aria-autocomplete="list"
				aria-expanded={g.dropdownOpen}
				aria-controls={g.dropdownOpen ? 'graph-matches' : undefined}
				aria-activedescendant={g.dropdownOpen && highlighted >= 0
					? `graph-match-${highlighted}`
					: undefined}
				bind:value={g.searchQ}
				oninput={() => {
					highlighted = -1;
					g.searchInput();
				}}
				onfocus={() => (g.dropdownOpen = g.matches.length > 0)}
				onkeydown={onSearchKey}
			/>
			{#if g.dropdownOpen}
				<ul
					id="graph-matches"
					role="listbox"
					aria-label="Matching entities"
					class="bg-popover text-popover-foreground shadow-float absolute z-20 mt-1 max-h-72 w-72 overflow-auto rounded-lg p-1"
				>
					{#each g.matches as m, i (m.entity_id)}
						<!-- The pointer picks an option without taking focus from the box; the keyboard picks it from
				     the box itself (`onSearchKey`), as the combobox pattern has it. -->
						<!-- svelte-ignore a11y_click_events_have_key_events -->
						<li
							id="graph-match-{i}"
							role="option"
							aria-selected={i === highlighted}
							class={[
								'flex w-full cursor-pointer items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-sm',
								i === highlighted ? 'bg-muted' : 'hover:bg-muted',
							]}
							onpointerdown={(e) => e.preventDefault()}
							onclick={() => g.pickFound(m)}
						>
							<span class="truncate">{m.name}</span>
							<span class="text-muted-foreground shrink-0 text-xs"
								>{typeLook(m.entity_type).name}{#if located}&nbsp;· {m.mention_count}×{/if}</span
							>
						</li>
					{:else}
						<li
							role="option"
							aria-disabled="true"
							aria-selected="false"
							class="text-muted-foreground px-2 py-1.5 text-sm"
						>
							{status.current?.cut
								? 'No entity matches among the entities read.'
								: 'No entity matches.'}
						</li>
					{/each}
				</ul>
			{/if}
		</div>
	</FitItem>
	<FitItem id="graph-overview" steps="icon:3">
		<FitTip tip="Overview: the graph's best-connected entities">
			{#snippet control(props)}
				<Button
					{...props}
					variant="ghost"
					size="xs"
					aria-label="Overview"
					disabled={!status.current?.built}
					onclick={() => g.showOverview()}><House /><span data-fit-word>Overview</span></Button
				>
			{/snippet}
		</FitTip>
	</FitItem>
{/snippet}

<!-- That a list of the entity's detail is not all there is. -->
{#snippet andMore(more: number)}
	{#if more > 0}<p class="text-muted-foreground mt-1 text-xs">
			and {more.toLocaleString()} more
		</p>{/if}
{/snippet}

{#snippet more()}
	<Button variant="ghost" size="xs" onclick={ask}><SquareTerminal /> Ask in Cypher…</Button>
	<PanelHelp title="How to read the graph" items={HELP} />
{/snippet}

<PanelFrame name="Graph" {scope} {more} {footer}>
	<div class="flex h-full">
		<!-- The container a width query measures (the panel's own width, not the window's); the row inside it
	     lays the entity's detail below the graph when narrow and beside it when wide. -->
		<div class="@container flex min-w-0 flex-1">
			<div class="relative flex min-w-0 flex-1 flex-col @2xl:flex-row">
				<!-- The graph keeps a usable height however short the panel: below it, the panel scrolls. -->
				<div class="flex min-h-72 min-w-0 flex-1 flex-col">
					<div class="relative min-h-0 flex-1">
						{#if status.error && !status.current}
							<div class="grid h-full place-items-center">
								<ReadFailure
									what="The knowledge graph could not be loaded."
									error={status.error}
									onretry={() => void status.refresh()}
								/>
							</div>
						{:else if !status.current}
							<div
								class="text-muted-foreground grid h-full place-items-center text-sm"
								role="status"
							>
								Reading the graph…
							</div>
						{:else if !status.current.built}
							<div class="grid h-full place-items-center p-6 text-center">
								<div class="max-w-sm">
									<p class="text-foreground text-sm font-medium">No knowledge graph yet</p>
									<p class="text-muted-foreground mt-1 text-xs">
										This dataset declares a knowledge graph, but its tables hold no entities yet.
									</p>
								</div>
							</div>
						{:else if g.failure}
							<div class="grid h-full place-items-center">
								<ReadFailure
									what={g.failure.what}
									error={g.failure.error}
									onretry={() => void g.retry()}
								/>
							</div>
						{:else}
							<DrawnGraph
								graph={g.steps}
								look={typeLook}
								empty={g.loading ? 'Reading the graph…' : 'No entities.'}
								undrawn="The graph is drawn with WebGPU. Each entity’s detail works without it."
								searched
								acts={[
									{
										title: 'Draw the graph around it',
										icon: ScanSearch,
										run: (id) => void g.selectEntity(id, { around: true }),
									},
								]}
								onselect={(id) => void g.selectEntity(id)}
								onrows={(ids, what) => g.listRows(ids, what)}
							/>
						{/if}
					</div>
				</div>

				<!-- ── entity panel: beside the graph when the panel is wide, below it when narrow, so the graph and
		     its marked node stay in view ───── -->
				{#if g.steps.paths}
					<GraphPaths graph={g.steps} onfollow={(ids, what) => g.listRows(ids, what)} />
				{:else if g.detailOpen && g.detail?.entity}
					{@const e = g.detail.entity}
					<GraphAside
						title={e.name}
						facts={[
							typeLook(e.entity_type).name,
							...(located ? [counted(e.mention_count, 'mention')] : []),
						]}
						behind={g.loading}
						onclose={() => (g.detailOpen = false)}
					>
						<GraphActs graph={g.steps} id={e.entity_id} />

						<GraphNeighbours
							heading="Related"
							neighbours={related}
							more={g.detail.more.neighbors}
							onpick={({ id }) => void g.selectEntity(id)}
							group={theirRows(`related to ${e.name}`, (ids, what) => g.listRows(ids, what))}
						/>

						<!-- Maximized, the rows beside are those passages'. -->
						{#if g.detail.passages.length > 0 && !(listing && own)}
							<h3 class="text-muted-foreground mt-4 mb-1 text-xs">
								Passages ({(g.detail.passages.length + g.detail.more.passages).toLocaleString()})
							</h3>
							<ul class="flex flex-col gap-1">
								{#each g.detail.passages as passage (passage.passage_id)}
									<li>
										<button
											type="button"
											class="hover:bg-muted/60 focus-visible:ring-ring/50 w-full rounded-md p-1.5 text-left outline-none focus-visible:ring-3"
											onclick={() => g.openPassage(passage)}
											title="Open in the player"
										>
											<span class="text-foreground flex items-center gap-1 text-xs">
												{#if timed && passage.start !== null}<span class="text-primary font-mono"
														>{fmtTime(passage.start)}</span
													>{/if}
												<span class="text-muted-foreground truncate">{passage.title}</span>
											</span>
											{#if passage.text}<span
													class="text-muted-foreground mt-0.5 line-clamp-2 block text-xs"
												>
													{passage.text}
												</span>{/if}
										</button>
									</li>
								{/each}
							</ul>
							{@render andMore(g.detail.more.passages)}
						{/if}

						{#if g.detail.cooccur.length > 0}
							<h3 class="text-muted-foreground mt-4 mb-1 text-xs">Co-occurs with</h3>
							<div class="flex flex-wrap gap-1">
								{#each g.detail.cooccur as co (co.entity_id)}
									{@const label = `${co.name} · ${co.shared}`}
									<ChipButton {label} title={label} onclick={() => g.selectEntity(co.entity_id)} />
								{/each}
							</div>
							{@render andMore(g.detail.more.cooccur)}
						{/if}
					</GraphAside>
				{/if}
			</div>
		</div>
		{#if listing && picked !== null}
			<!-- Maximized, the graph stands in for its page: the rows mentioning the entity, or a path's, playable in place. It
			     takes the graph's height and scrolls, and never lends its own, as the detail beside it. -->
			<div class="border-border w-96 max-w-[40%] shrink-0 [contain:size] border-l">
				<SearchRowsPanel
					title={picked}
					empty="No row mentions them."
					onClose={() => explore.dismissMapSelection()}
				/>
			</div>
		{/if}
	</div>
</PanelFrame>
