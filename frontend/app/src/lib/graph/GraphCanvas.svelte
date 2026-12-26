<script lang="ts">
	/**
	 * A graph drawn (`./gpu-graph.svelte`) with every act on its nodes, for the knowledge graph and a plain table's alike:
	 * a click selects a node, a double click expands it in place or collapses it again, a drag moves it, a secondary click
	 * opens its menu, and while paths are asked for the next node picked is where they lead. What it waits for, what it is
	 * narrowed to and why an act drew nothing are said over the canvas; what an act drew is seen, and counted in the footer.
	 *
	 * THE KEYBOARD, since a canvas has no elements of its own: the graph is a listbox of its nodes, one of them the active
	 * option, worked by the keys of `./graph-keys.ts`, which the sheet of shortcuts lists; the node's menu offers its acts,
	 * and the command palette those on the node selected. The active option is a real element holding the node's name and
	 * state, so a screen reader reads each node as it is reached; only that one is in the page, which the listbox pattern
	 * allows with its place and the count said.
	 */
	import {
		ArrowLeft,
		ArrowRight,
		Focus,
		Maximize2,
		Minimize2,
		MousePointer2,
		Move,
		Network,
		Route,
		ScanSearch,
	} from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import * as DropdownMenu from '@ui-kit/core/dropdown-menu';
	import type { Snippet } from 'svelte';
	import { on } from 'svelte/events';
	import { counted } from '#lib/dock/panel-footer.ts';
	import { ownWindow } from '@ui-kit/core/element-size';
	import { failureText } from '#lib/failure.ts';
	import { NOTE } from '@workbench/gpu/over-canvas';
	import GpuGraph from './gpu-graph.svelte';
	import GraphHistory from './GraphHistory.svelte';
	import { controlTakes } from '#lib/shell/key-owner.ts';
	import Keycaps from '#lib/shell/keycaps.svelte';
	import { pageActions } from '#lib/shell/page-actions.svelte.ts';
	import { pressed, printed, shortcuts, type Shortcut } from '#lib/shell/shortcuts.svelte.ts';
	import { GRAPH_KEYS } from './graph-keys.ts';
	import { between, towards } from './graph-parts.ts';
	import { MOST_NODES, type GraphSteps } from './graph-steps.svelte.ts';
	import { told } from './graph-words.ts';
	import Sayings from './Sayings.svelte';
	import type { TypeIconName } from './type-icons.ts';

	let {
		steps,
		what = 'the graph',
		typeOf,
		icons = null,
		relations,
		weights,
		weighed,
		nodeRgb,
		shown = null,
		width,
		height,
		selected,
		onselect,
		onaround,
		onopen,
		onrows,
		legend,
	}: {
		steps: GraphSteps;
		/** What it draws, which tells it from another graph on the page. */
		what?: string;
		/** What a node's type is called, empty for none. */
		typeOf: (type: string) => string;
		icons?: readonly TypeIconName[] | null;
		relations: readonly string[];
		weights: ArrayLike<number>;
		/** What the weight of all that joins two nodes says, empty for nothing worth saying. */
		weighed: (weight: number) => string;
		nodeRgb: Uint8Array;
		shown?: Uint8Array | null;
		width: number;
		height: number;
		/** The node selected, by its id. */
		selected: string | null;
		/** A node was picked: selected, or the other end of the paths asked for. */
		onselect: (id: string) => void;
		/** Draw a node's own neighbourhood in the graph's place, where the graph has such a read. */
		onaround?: (id: string) => void;
		/** Show a node in the Graph panel, for a graph drawn elsewhere. */
		onopen?: (id: string) => void;
		/** List the rows of several nodes, called `what`. */
		onrows: (ids: readonly string[], what: string) => void;
		/** What stands at the graph's foot, beside the zoom controls. */
		legend?: Snippet;
	} = $props();

	type Arrow = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight';

	const id = $props.id();
	/** The most of what the relationships from one node to another say that their card holds; a node's detail lists more. */
	const MOST_SAID = 3;
	/** How wide the canvas is where the arrows beside its zoom have room for their words, CSS px. */
	const WORDED = 640;
	let gpu = $state<ReturnType<typeof GpuGraph> | null>(null);
	let list = $state<HTMLElement | null>(null);
	const ids = $derived(steps.shown.nodes.id);
	const laid = $derived(steps.laid);

	const best = $derived(
		laid.degree.reduce((most, d, i) => (d > (laid.degree[most] ?? -1) ? i : most), 0),
	);
	const marker = $derived(selected === null ? null : (laid.idToIdx.get(selected) ?? null));

	/** The node the reader was on last, by its id, and the one the keys act on: that one for as long as it is drawn, else
	 *  the one selected, else the best connected. */
	let last = $state<string | null>(null);
	const active = $derived(
		[last, selected].find((node) => node !== null && steps.has(node)) ?? ids[best] ?? null,
	);
	/** Whether the graph is worked by its keys: only then is their node drawn as theirs, not where the pointer gave the
	 *  graph the focus. */
	let keyed = $state(false);
	const cursor = $derived(keyed && active !== null ? (laid.idToIdx.get(active) ?? null) : null);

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
	/** Whether a key opened it, so the graph has its keys' marks back once it closes. */
	let menuKeyed = false;
	function openMenu(node: string, x: number, y: number): void {
		menuKeyed = keyed;
		menu = { node, anchor: { getBoundingClientRect: () => new DOMRect(x, y, 0, 0) } };
	}

	const expanded = (node: string): boolean => steps.expansionOf(node) !== null;

	/** How far a key moves a node, CSS px, and which way each does. */
	const NUDGE = 24;
	const WAYS: Readonly<Record<Arrow, readonly [number, number]>> = {
		ArrowLeft: [-1, 0],
		ArrowUp: [0, -1],
		ArrowRight: [1, 0],
		ArrowDown: [0, 1],
	};
	function nudge(node: string, { key, repeat }: KeyboardEvent): void {
		const by = NUDGE * (gpu?.unit() ?? 0);
		const [x, y] = WAYS[key as Arrow];
		steps.move(node, [x * by, y * by], repeat);
	}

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

	/** Hand the graph the focus, for the keys or from the pointer. */
	const takeFocus = (forKeys: boolean): void =>
		list?.focus({ preventScroll: true, focusVisible: forKeys });

	function onkeydown(event: KeyboardEvent): void {
		// Held with the wheel, a modifier is the pointer's.
		if (['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return;
		keyed = true;
		// The press forward is the one back with Shift held, so it is asked first.
		const step = pressed(event, GRAPH_KEYS.forward)
			? () => steps.forward()
			: pressed(event, GRAPH_KEYS.back)
				? () => steps.back()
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
			return () => (last = ids[towards(laid.x, laid.y, at, event.key as Arrow)] ?? node);
		if (on('nudge')) return () => nudge(node, event);
		if (on('home')) return () => (last = ids[best] ?? null);
		if (on('select')) return () => onselect(node);
		if (on('expand')) return () => void steps.toggle(node);
		if (on('narrow')) return () => steps.narrow(steps.only === node ? null : node);
		if (on('paths')) return () => steps.startPath(node);
		if (on('menu')) return () => menuAt(node);
		return null;
	}
	/** While a node or a place is being picked, Escape ends that wherever the focus is, a detail's button that began it
	 *  included, before it closes anything of the page's. */
	const picking = $derived((steps.placing ?? steps.pathFrom) !== null);
	const cancels = (node: HTMLElement): (() => void) | void => {
		if (!picking) return;
		return on(
			ownWindow(node),
			'keydown',
			(event) => {
				if (!pressed(event, GRAPH_KEYS.cancel) || controlTakes(event)) return;
				event.preventDefault();
				steps.cancelPicking();
			},
			{ capture: true },
		);
	};

	function menuAt(node: string): void {
		const at = gpu?.clientPlace(laid.idToIdx.get(node) ?? -1);
		if (at) openMenu(node, at.x, at.y);
	}

	const said = $derived(steps.said);

	/** What all that joins the two nodes of an edge says: what runs as it does, then what runs back; and what it weighs. */
	function read(edge: number) {
		const { source, target, type, description } = steps.shown.edges;
		const ways = between(laid.edges, edge).filter((way) => way.length > 0);
		return {
			ways: ways.map((way) => {
				const rows = way.map((e) => laid.edgeRow[e]!);
				const every = (of: readonly string[]): string => rows.map((row) => of[row]).join('\n');
				const ends = {
					from: steps.nameOf(source[rows[0]!]!),
					to: steps.nameOf(target[rows[0]!]!),
				};
				return { ...ends, ...told(every(type), every(description), ends) };
			}),
			stands: weighed(ways.flat().reduce((sum, e) => sum + (weights[e] ?? 0), 0)),
		};
	}

	$effect(() =>
		shortcuts.offer(() => [
			{
				heading: 'The Graph',
				note: 'While the graph has the focus: the arrows go from one to the next, and the others act on the one they are on.',
				items: Object.values(GRAPH_KEYS),
			},
		]),
	);
	$effect(() =>
		pageActions.offer(() => {
			const node = selected !== null && steps.has(selected) ? selected : null;
			const name = node === null ? 'the one selected' : steps.nameOf(node);
			const unavailable = node === null ? `nothing in ${what} is selected` : undefined;
			const act = (run: (node: string) => void) => (): void => {
				if (node !== null) run(node);
			};
			return [
				{
					key: `${id}-expand`,
					title:
						node !== null && expanded(node)
							? `Take away the neighbours added around ${name}`
							: `Add the neighbours of ${name} to ${what}`,
					icon: node !== null && expanded(node) ? Minimize2 : Maximize2,
					shortcut: GRAPH_KEYS.expand,
					unavailable,
					run: act((node) => void steps.toggle(node)),
				},
				{
					key: `${id}-paths`,
					title: `Find the paths from ${name} to another`,
					icon: Route,
					shortcut: GRAPH_KEYS.paths,
					unavailable,
					run: act((node) => steps.startPath(node)),
				},
				{
					key: `${id}-narrow`,
					title:
						steps.only === null ? `Show ${name} and its neighbours alone` : `Show all of ${what}`,
					icon: Focus,
					shortcut: GRAPH_KEYS.narrow,
					unavailable: steps.only === null ? unavailable : undefined,
					run: () => steps.narrow(steps.only === null ? node : null),
				},
				{
					key: `${id}-back`,
					title: `Go back a step on ${what}`,
					icon: ArrowLeft,
					shortcut: GRAPH_KEYS.back,
					unavailable: steps.behind === null ? 'it stands as it was opened' : undefined,
					run: () => steps.back(),
				},
				{
					key: `${id}-forward`,
					title: `Go forward a step on ${what}`,
					icon: ArrowRight,
					shortcut: GRAPH_KEYS.forward,
					unavailable: steps.ahead === null ? 'it stands at its last step' : undefined,
					run: () => steps.forward(),
				},
			];
		}),
	);
	/** The keys in a line, for a screen reader reaching the graph. */
	const keysSaid = Object.values(GRAPH_KEYS)
		.map((key) => `${printed(key)[0]?.join(' ')}: ${key.does}.`)
		.join(' ');
</script>

{#snippet key(shortcut: Shortcut)}
	<span class="ml-auto pl-4" aria-hidden="true"><Keycaps {shortcut} /></span>
{/snippet}

{#snippet note(words: string)}
	<span class="min-w-0">{words}</span>
{/snippet}

{#snippet foot()}
	<div class="min-w-0 flex-1">{@render legend?.()}</div>
	<GraphHistory {steps} worded={width >= WORDED} onspent={takeFocus} />
{/snippet}

{#snippet reading(edge: number)}
	{@const { ways, stands } = read(edge)}
	<div class="flex flex-col gap-1 p-2.5">
		{#each ways as { from, to, relation, said }, i (i)}
			<p class={['text-sm break-words', i > 0 && 'mt-1.5']}>
				{from}
				<ArrowRight class="text-muted-foreground inline size-3.5" aria-label="to" />
				{to}
			</p>
			{#if relation}<p class="text-muted-foreground">{relation}</p>{/if}
			<Sayings {said} most={MOST_SAID} class="line-clamp-4" />
		{/each}
		{#if stands}<p class="text-muted-foreground">{stands}</p>{/if}
	</div>
{/snippet}

<div class="absolute inset-0" data-map {@attach cancels}>
	<!-- The pointer acts on the drawing and leaves the focus on the listbox, whose keys the graph is worked by. -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		class="absolute inset-0"
		onmousedown={(event) => {
			// The drawing's own buttons keep the focus they take; any other press would hand it to the panel around the graph.
			if (event.target instanceof Element && event.target.closest('button')) return;
			event.preventDefault();
			// The keys act from the node last on, but nothing is drawn as theirs until one is pressed.
			takeFocus(false);
			keyed = false;
		}}
	>
		<div
			bind:this={list}
			class={[
				'pointer-events-none absolute inset-0 z-10 outline-none',
				keyed && 'ring-ring ring-2 ring-inset',
			]}
			role="listbox"
			data-in-page
			tabindex="0"
			aria-label="Nodes of {what}"
			aria-describedby="{id}-keys"
			aria-activedescendant={cursor === null ? undefined : `${id}-${cursor}`}
			{onkeydown}
			onfocus={() => (keyed = list?.matches(':focus-visible') ?? false)}
			onblur={() => (keyed = false)}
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
			only={steps.only}
			{width}
			{height}
			markerIndex={marker}
			{cursor}
			{along}
			onPick={(index, at) => {
				if (steps.placing !== null) return steps.place(at);
				const node = index === null ? undefined : ids[index];
				if (node === undefined) return;
				last = node;
				onselect(node);
			}}
			onOpen={(index) => {
				const node = ids[index];
				if (node !== undefined && steps.pathFrom === null) void steps.toggle(node);
			}}
			onMove={(index, by) => {
				const node = ids[index];
				if (node === undefined) return;
				last = node;
				steps.move(node, by);
			}}
			hanging={(index) =>
				steps.hangingOn(ids[index] ?? '').flatMap((node) => laid.idToIdx.get(node) ?? [])}
			onMenu={(index, x, y) => {
				const node = ids[index];
				if (node === undefined) return;
				last = node;
				openMenu(node, x, y);
			}}
			onfit={() => void steps.fitAsked()}
			{reading}
			{foot}
		/>
	</div>
	<p id="{id}-keys" class="sr-only">{keysSaid}</p>

	<!-- What the graph is narrowed to, what it waits for and why the last act drew nothing, one line each. -->
	<div
		class="pointer-events-none absolute top-2 right-2 left-2 z-10 flex flex-col items-start gap-1"
		role="status"
	>
		{#if steps.placing !== null}
			<div class={NOTE} data-over-canvas>
				<Move class="text-primary size-3.5 shrink-0" aria-hidden="true" />
				{@render note(`Moving ${steps.nameOf(steps.placing)}: click where it should stand`)}
				<Button variant="ghost" size="xs" onclick={() => steps.cancelPicking()}>Cancel</Button>
			</div>
		{/if}
		{#if steps.pathFrom !== null}
			<div class={NOTE} data-over-canvas>
				<Route class="text-primary size-3.5 shrink-0" aria-hidden="true" />
				{@render note(
					steps.searching === null
						? `Paths from ${steps.nameOf(steps.pathFrom)}: pick where to${onaround ? ', in the graph or by its search' : ' in the graph'}`
						: `Searching the paths from ${steps.nameOf(steps.pathFrom)}…`,
				)}
				<Button variant="ghost" size="xs" onclick={() => steps.cancelPicking()}>Cancel</Button>
			</div>
		{/if}
		{#if steps.only !== null}
			{@const only = steps.only}
			{@const near = steps.narrowed().length - 1}
			<div class={NOTE} data-over-canvas>
				<Focus class="text-primary size-3.5 shrink-0" aria-hidden="true" />
				{@render note(`Only ${steps.nameOf(only)} and its ${counted(near, 'neighbour')}`)}
				<Button
					variant="ghost"
					size="xs"
					title="List the rows of {steps.nameOf(only)} and its neighbours"
					onclick={() => onrows(steps.narrowed(), `${steps.nameOf(only)} and its neighbours`)}
					>List rows</Button
				>
				<Button variant="ghost" size="xs" onclick={() => steps.narrow(null)}>Show all</Button>
			</div>
		{/if}
		{#if said !== null}
			<div class={NOTE} data-over-canvas>
				{#if said.kind === 'nothing'}
					{@render note(`All of ${steps.nameOf(said.id)}’s neighbours are shown`)}
				{:else if said.kind === 'full'}
					{@render note(
						`The graph draws at most ${MOST_NODES.toLocaleString()} at once: collapse some first`,
					)}
				{:else}
					<span class="text-destructive min-w-0">{said.what} {failureText(said.error)}</span>
				{/if}
			</div>
		{/if}
	</div>
</div>

<DropdownMenu.Root open={menu !== null} onOpenChange={(open) => !open && (menu = null)}>
	<DropdownMenu.Content
		customAnchor={menu?.anchor}
		align="start"
		aria-label={menu ? `Acts on ${steps.nameOf(menu.node)}` : undefined}
		onCloseAutoFocus={(e) => {
			e.preventDefault();
			takeFocus(menuKeyed);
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
			<DropdownMenu.Item class="text-xs" onSelect={() => steps.startPlacing(node)}>
				<Move /> Move… {@render key(GRAPH_KEYS.nudge)}
			</DropdownMenu.Item>
			{#if onaround}
				<DropdownMenu.Item class="text-xs" onSelect={() => onaround(node)}>
					<ScanSearch /> Draw the graph around it
				</DropdownMenu.Item>
			{/if}
			{#if onopen}
				<DropdownMenu.Item class="text-xs" onSelect={() => onopen(node)}>
					<Network /> Open in the Graph panel
				</DropdownMenu.Item>
			{/if}
		{/if}
	</DropdownMenu.Content>
</DropdownMenu.Root>
