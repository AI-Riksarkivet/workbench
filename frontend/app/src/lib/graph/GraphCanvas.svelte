<script lang="ts">
	/**
	 * A graph drawn (`./gpu-graph.svelte`) with every act on its nodes, for the knowledge graph and a plain table's alike:
	 * a click selects a node, a double click expands it in place or collapses it again, a secondary click opens its menu,
	 * and while paths are asked for the next node picked is where they lead. What the last act did is said over the canvas,
	 * with the way back.
	 *
	 * THE KEYBOARD, since a canvas has no elements of its own: the graph is a listbox of its nodes, one of them the active
	 * option, worked by the keys of `./graph-keys.ts`, which the sheet of shortcuts lists; the node's menu offers its acts,
	 * and the command palette those on the node selected. The active option is a real element holding the node's name and state, so a screen reader reads each node as it is
	 * reached; only that one is in the page, which the listbox pattern allows with its place and the count said.
	 */
	import {
		Focus,
		Maximize2,
		Minimize2,
		MousePointer2,
		Redo2,
		Route,
		ScanSearch,
		Undo2,
	} from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import * as DropdownMenu from '@ui-kit/core/dropdown-menu';
	import { counted } from '#lib/dock/panel-footer.ts';
	import { failureText } from '#lib/failure.ts';
	import GpuGraph from './gpu-graph.svelte';
	import Keycaps from '#lib/shell/keycaps.svelte';
	import { pageActions } from '#lib/shell/page-actions.svelte.ts';
	import { pressed, printed, shortcuts, type Shortcut } from '#lib/shell/shortcuts.svelte.ts';
	import { GRAPH_KEYS } from './graph-keys.ts';
	import { towards } from './graph-parts.ts';
	import { MOST_NODES, type GraphSteps } from './graph-steps.svelte.ts';
	import type { TypeIconName } from './type-icons.ts';

	let {
		steps,
		typeOf,
		icons = null,
		relations,
		weights,
		nodeRgb,
		shown = null,
		width,
		height,
		background,
		selected,
		onselect,
		onaround,
		onrows,
	}: {
		steps: GraphSteps;
		/** What a node's type is called, empty for none. */
		typeOf: (type: string) => string;
		icons?: readonly TypeIconName[] | null;
		relations: readonly string[];
		weights: ArrayLike<number>;
		nodeRgb: Uint8Array;
		shown?: Uint8Array | null;
		width: number;
		height: number;
		background: string;
		/** The node selected, by its id. */
		selected: string | null;
		/** A node was picked: selected, or the other end of the paths asked for. */
		onselect: (id: string) => void;
		/** Draw a node's own neighbourhood in the graph's place, where the graph has such a read. */
		onaround?: (id: string) => void;
		/** List the rows of several nodes, called `what`. */
		onrows: (ids: readonly string[], what: string) => void;
	} = $props();

	type Arrow = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight';

	const id = $props.id();
	let gpu = $state<ReturnType<typeof GpuGraph> | null>(null);
	let list = $state<HTMLElement | null>(null);
	const ids = $derived(steps.shown.nodes.id);
	const laid = $derived(steps.laid);

	/** The node the keys are on, by its id, so it stays through a change of the graph; none while the graph lacks the
	 *  keyboard's focus. */
	let active = $state<string | null>(null);
	let focused = $state(false);
	const cursor = $derived(focused && active !== null ? (laid.idToIdx.get(active) ?? null) : null);
	const best = $derived(
		laid.degree.reduce((most, d, i) => (d > (laid.degree[most] ?? -1) ? i : most), 0),
	);
	const marker = $derived(selected === null ? null : (laid.idToIdx.get(selected) ?? null));

	const route = $derived(steps.route);
	const along = $derived(route?.map((node) => laid.idToIdx.get(node) ?? -1) ?? null);
	/** The nodes' names, those of a path followed numbered in its order. */
	const names = $derived.by(() => {
		if (route === null) return steps.shown.nodes.name;
		const place = new Map(route.map((node, i) => [node, i + 1]));
		return steps.shown.nodes.name.map((name, i) => {
			const at = place.get(ids[i]!);
			return at === undefined ? name : `${at}. ${name}`;
		});
	});

	/** The menu's node, and where it stands: the pointer, or the node itself for a key. */
	let menu = $state.raw<{ node: string; anchor: { getBoundingClientRect: () => DOMRect } } | null>(
		null,
	);
	function openMenu(node: string, x: number, y: number): void {
		menu = { node, anchor: { getBoundingClientRect: () => new DOMRect(x, y, 0, 0) } };
	}

	const expanded = (node: string): boolean => steps.expansionOf(node) !== null;

	/** What a screen reader hears of the active node. */
	const described = $derived.by(() => {
		if (active === null || cursor === null) return '';
		const type = typeOf(steps.shown.nodes.type[cursor] ?? '');
		const grown = steps.expansionOf(active);
		return [
			names[cursor],
			...(type === '' ? [] : [type]),
			`joined to ${counted(laid.degree[cursor] ?? 0, 'node')} here`,
			...(grown ? ['expanded', ...(grown.more > 0 ? [`${grown.more} more not shown`] : [])] : []),
			...(steps.only === active ? ['shown with its neighbours alone'] : []),
		].join(', ');
	});

	function onfocus(): void {
		focused = true;
		if (active === null || !laid.idToIdx.has(active))
			active = (selected !== null && steps.has(selected) ? selected : ids[best]) ?? null;
	}

	function onkeydown(event: KeyboardEvent): void {
		if (!focused) onfocus();
		// The redo's press is the undo's with Shift held, so it is asked first.
		const step = pressed(event, GRAPH_KEYS.redo)
			? () => steps.redo()
			: pressed(event, GRAPH_KEYS.undo)
				? () => steps.undo()
				: pressed(event, GRAPH_KEYS.cancel) && steps.pathFrom !== null
					? () => steps.cancelPath()
					: null;
		const act = step ?? (active === null || cursor === null ? null : actOf(event, active, cursor));
		if (act === null) return;
		event.preventDefault();
		act();
	}
	/** What a key does to the node the keys are on. */
	function actOf(event: KeyboardEvent, node: string, at: number): (() => void) | null {
		const on = (key: keyof typeof GRAPH_KEYS): boolean => pressed(event, GRAPH_KEYS[key]);
		if (on('move'))
			return () => (active = ids[towards(laid.x, laid.y, at, event.key as Arrow)] ?? node);
		if (on('home')) return () => (active = ids[best] ?? null);
		if (on('select')) return () => onselect(node);
		if (on('expand')) return () => void steps.toggle(node);
		if (on('narrow')) return () => steps.narrow(steps.only === node ? null : node);
		if (on('paths')) return () => steps.startPath(node);
		if (on('menu')) return () => menuAt(node);
		return null;
	}
	function menuAt(node: string): void {
		const at = gpu?.clientPlace(laid.idToIdx.get(node) ?? -1);
		if (at) openMenu(node, at.x, at.y);
	}

	const said = $derived(steps.said);

	$effect(() =>
		shortcuts.offer(() => [
			{
				heading: 'The Graph',
				note: 'While the graph has the focus, on the node the keys are on.',
				items: Object.values(GRAPH_KEYS),
			},
		]),
	);
	$effect(() =>
		pageActions.offer(() => {
			const node = selected !== null && steps.has(selected) ? selected : null;
			const name = node === null ? 'the node selected' : steps.nameOf(node);
			const unavailable = node === null ? 'no node of the graph is selected' : undefined;
			const act = (run: (node: string) => void) => (): void => {
				if (node !== null) run(node);
			};
			return [
				{
					key: 'graph-expand',
					title:
						node !== null && expanded(node)
							? `Take away the neighbours added around ${name}`
							: `Add the neighbours of ${name} to the graph`,
					icon: node !== null && expanded(node) ? Minimize2 : Maximize2,
					shortcut: GRAPH_KEYS.expand,
					unavailable,
					run: act((node) => void steps.toggle(node)),
				},
				{
					key: 'graph-paths',
					title: `Find the paths from ${name} to another`,
					icon: Route,
					shortcut: GRAPH_KEYS.paths,
					unavailable,
					run: act((node) => steps.startPath(node)),
				},
				{
					key: 'graph-narrow',
					title:
						steps.only === null ? `Show ${name} and its neighbours alone` : 'Show all of the graph',
					icon: Focus,
					shortcut: GRAPH_KEYS.narrow,
					unavailable: steps.only === null ? unavailable : undefined,
					run: () => steps.narrow(steps.only === null ? node : null),
				},
				{
					key: 'graph-undo',
					title: GRAPH_KEYS.undo.does,
					icon: Undo2,
					shortcut: GRAPH_KEYS.undo,
					unavailable: steps.canUndo ? undefined : 'no step was made on it',
					run: () => steps.undo(),
				},
				{
					key: 'graph-redo',
					title: `Redo a step on the graph`,
					icon: Redo2,
					shortcut: GRAPH_KEYS.redo,
					unavailable: steps.canRedo ? undefined : 'no step was undone',
					run: () => steps.redo(),
				},
			];
		}),
	);
	/** The keys in a line, for a screen reader reaching the graph. */
	const keysSaid = Object.values(GRAPH_KEYS)
		.map((key) => `${printed(key)[0]?.join(' ')}: ${key.does}.`)
		.join(' ');
</script>

<!-- The pointer acts on the drawing and leaves the focus on the listbox, whose keys the graph is worked by. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
	class="absolute inset-0"
	onpointerdown={(event) => {
		// The drawing's own buttons keep the focus they take.
		if (event.target instanceof Element && event.target.closest('button')) return;
		// The keys act from the node last on, but nothing is drawn as theirs until one is pressed.
		list?.focus({ preventScroll: true });
		focused = false;
	}}
>
	<div
		bind:this={list}
		class="focus-visible:ring-ring pointer-events-none absolute inset-0 z-10 outline-none focus-visible:ring-2 focus-visible:ring-inset"
		role="listbox"
		data-in-page
		tabindex="0"
		aria-label="Nodes of the graph"
		aria-describedby="{id}-keys"
		aria-activedescendant={cursor === null ? undefined : `${id}-${cursor}`}
		{onkeydown}
		{onfocus}
		onblur={() => (focused = false)}
	>
		{#if cursor !== null}
			{#key cursor}
				<div
					id="{id}-{cursor}"
					class="sr-only"
					role="option"
					aria-selected={active === selected}
					aria-posinset={cursor + 1}
					aria-setsize={ids.length}
				>
					{described}
				</div>
			{/key}
		{/if}
	</div>
	<GpuGraph
		bind:this={gpu}
		{laid}
		{names}
		{icons}
		{relations}
		{weights}
		{nodeRgb}
		{shown}
		fitBounds={steps.fitBounds}
		{width}
		{height}
		{background}
		markerIndex={marker}
		{cursor}
		{along}
		onPick={(index) => {
			const node = index === null ? undefined : ids[index];
			if (node === undefined) return;
			active = node;
			onselect(node);
		}}
		onOpen={(index) => {
			const node = ids[index];
			if (node !== undefined && steps.pathFrom === null) void steps.toggle(node);
		}}
		onMenu={(index, x, y) => {
			const node = ids[index];
			if (node === undefined) return;
			active = node;
			openMenu(node, x, y);
		}}
		onfit={() => void steps.fitAsked()}
	/>
</div>
<p id="{id}-keys" class="sr-only">{keysSaid}</p>

{#snippet key(shortcut: Shortcut)}
	<span class="ml-auto pl-4" aria-hidden="true"><Keycaps {shortcut} /></span>
{/snippet}

{#snippet note(words: string)}
	<span class="min-w-0">{words}</span>
{/snippet}

<!-- What the graph is narrowed to, what it waits for and what the last act did, one line each. -->
<div
	class="pointer-events-none absolute top-2 right-2 left-2 z-10 flex flex-col items-start gap-1 text-xs"
	role="status"
>
	{#if steps.pathFrom !== null}
		<div class="graph-note" data-over-canvas>
			<Route class="text-primary size-3.5 shrink-0" aria-hidden="true" />
			{@render note(
				steps.searching === null
					? `Paths from ${steps.nameOf(steps.pathFrom)}: pick where to${onaround ? ', in the graph or by its search' : ' in the graph'}`
					: `Searching the paths from ${steps.nameOf(steps.pathFrom)}…`,
			)}
			<Button variant="secondary" size="xs" onclick={() => steps.cancelPath()}>Cancel</Button>
		</div>
	{/if}
	{#if steps.only !== null}
		{@const only = steps.only}
		{@const near = steps.narrowed().length - 1}
		<div class="graph-note" data-over-canvas>
			<Focus class="text-primary size-3.5 shrink-0" aria-hidden="true" />
			{@render note(`Only ${steps.nameOf(only)} and its ${counted(near, 'neighbour')}`)}
			<Button
				variant="secondary"
				size="xs"
				onclick={() => onrows(steps.narrowed(), `${steps.nameOf(only)} and its neighbours`)}
				>List rows</Button
			>
			<Button variant="secondary" size="xs" onclick={() => steps.narrow(null)}>Show all</Button>
		</div>
	{/if}
	{#if said !== null}
		<div class="graph-note" data-over-canvas>
			{#if said.kind === 'expanded'}
				{@const { id: node, added, more } = said}
				{@render note(
					`${counted(added.length, 'neighbour')} added around ${steps.nameOf(node)}${more > 0 ? `, the heaviest; ${more.toLocaleString()} more not shown` : ''}`,
				)}
				<Button
					variant="secondary"
					size="xs"
					onclick={() => onrows(added, `added around ${steps.nameOf(node)}`)}>List rows</Button
				>
				<Button variant="secondary" size="xs" onclick={() => steps.collapse(node)}>Collapse</Button>
			{:else if said.kind === 'nothing'}
				{@render note(`${steps.nameOf(said.id)} has no neighbour that is not shown`)}
			{:else if said.kind === 'full'}
				{@render note(
					`The graph holds the ${MOST_NODES.toLocaleString()} nodes it draws at most: collapse some first`,
				)}
			{:else}
				<span class="text-destructive min-w-0">{said.what} {failureText(said.error)}</span>
			{/if}
		</div>
	{/if}
</div>

<DropdownMenu.Root open={menu !== null} onOpenChange={(open) => !open && (menu = null)}>
	<DropdownMenu.Content
		customAnchor={menu?.anchor}
		align="start"
		aria-label={menu ? `Acts on ${steps.nameOf(menu.node)}` : undefined}
		onCloseAutoFocus={(e) => {
			e.preventDefault();
			list?.focus({ preventScroll: true });
		}}
	>
		{#if menu}
			{@const { node } = menu}
			<DropdownMenu.Item class="text-xs" onSelect={() => onselect(node)}>
				<MousePointer2 /> Select {@render key(GRAPH_KEYS.select)}
			</DropdownMenu.Item>
			<DropdownMenu.Item class="text-xs" onSelect={() => void steps.toggle(node)}>
				{#if expanded(node)}<Minimize2 /> Collapse{:else}<Maximize2 /> Expand{/if}
				{@render key(GRAPH_KEYS.expand)}
			</DropdownMenu.Item>
			<DropdownMenu.Item
				class="text-xs"
				onSelect={() => steps.narrow(steps.only === node ? null : node)}
			>
				<Focus />
				{steps.only === node ? 'Show all' : 'Neighbours only'}
				{@render key(GRAPH_KEYS.narrow)}
			</DropdownMenu.Item>
			<DropdownMenu.Item class="text-xs" onSelect={() => steps.startPath(node)}>
				<Route /> Paths from here… {@render key(GRAPH_KEYS.paths)}
			</DropdownMenu.Item>
			{#if onaround}
				<DropdownMenu.Item class="text-xs" onSelect={() => onaround(node)}>
					<ScanSearch /> Draw the graph around it
				</DropdownMenu.Item>
			{/if}
		{/if}
	</DropdownMenu.Content>
</DropdownMenu.Root>

<style>
	.graph-note {
		pointer-events: auto;
		display: flex;
		max-width: 100%;
		align-items: center;
		gap: 0.5rem;
		border: 1px solid var(--border);
		background: var(--card);
		padding: 0.25rem 0.5rem;
	}
</style>
