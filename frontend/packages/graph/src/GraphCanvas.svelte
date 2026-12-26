<script module lang="ts">
	import type { Component } from 'svelte';

	/** Something an app offers to do to a node, in its menu after the graph's own acts. */
	export interface GraphAct {
		title: string;
		icon?: Component;
		run: (id: string) => void;
	}

	/** What picking a node does in an app, beside selecting it. */
	export interface GraphPick {
		/** In words, beginning with a capital, for the list of keys: "Select it, and show its letters". */
		does: string;
		run: (id: string) => void;
	}

	/** Something an app offers to do to several nodes together, called `what`. */
	export interface GraphGroupAct {
		label: string;
		/** What it does, in a sentence, for the label's tooltip. */
		title?: (what: string) => string;
		run: (ids: readonly string[], what: string) => void;
	}
</script>

<script lang="ts">
	/**
	 * A graph drawn (`./gpu-graph.svelte`) with every act on its nodes: a click selects a node, a double click expands it
	 * in place or collapses it again, a drag moves it, a secondary click opens its menu, and while paths are asked for the
	 * next node picked is where they lead. What it waits for, what it is narrowed to and why an act drew nothing are said
	 * over the canvas; what an act drew is seen.
	 *
	 * THE KEYBOARD, since a canvas has no elements of its own: the graph is a listbox of its nodes, one of them the active
	 * option, worked by the keys of `./graph-keys.ts`, which an app may list; the node's menu offers its acts. The active
	 * option is a real element holding the node's name and state, so a screen reader reads each node as it is reached; only
	 * that one is in the page, which the listbox pattern allows with its place and the count said.
	 */
	import {
		ArrowRight,
		Focus,
		Maximize2,
		Minimize2,
		MousePointer2,
		Move,
		Route,
	} from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import * as DropdownMenu from '@ui-kit/core/dropdown-menu';
	import type { Snippet } from 'svelte';
	import { on } from 'svelte/events';
	import { ownWindow } from '@ui-kit/core/element-size';
	import { NOTE } from '@workbench/gpu/over-canvas';
	import GpuGraph from './gpu-graph.svelte';
	import GraphHistory from './GraphHistory.svelte';
	import { controlTakes } from '@workbench/keys/owner';
	import Keycaps from '@workbench/keys/Keycaps.svelte';
	import { pressed, printed, type Shortcut } from '@workbench/keys';
	import { graphKeys, type GraphKeys } from './graph-keys.ts';
	import { between, descriptionOf, towards, typeOf } from './graph-parts.ts';
	import { MOST_NODES, type GraphState } from './graph-state.svelte.ts';
	import { counted, told } from './graph-words.ts';
	import Sayings from './Sayings.svelte';
	import type { TypeIconName } from './type-icons.ts';

	let {
		graph,
		what,
		typeName,
		icons,
		relations,
		weights,
		weighed,
		nodeRgb,
		shown,
		width,
		height,
		failed,
		searched = false,
		acts = [],
		pick: picks,
		group,
		onhover,
		onfollow,
		legend,
	}: {
		graph: GraphState;
		what: string;
		/** What a node's type is called, empty for none. */
		typeName: (type: string) => string;
		icons: readonly (TypeIconName | undefined)[] | null;
		relations: readonly string[];
		weights: ArrayLike<number>;
		weighed: (weight: number) => string;
		nodeRgb: Uint8Array;
		shown: Uint8Array | null;
		width: number;
		height: number;
		failed: (error: unknown) => string;
		searched?: boolean;
		acts?: readonly GraphAct[];
		pick?: GraphPick;
		group?: GraphGroupAct;
		onhover?: (id: string | null) => void;
		onfollow?: (ids: readonly string[], what: string) => void;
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
	const keys = $derived(graphKeys(graph, picks?.does));
	const selected = $derived(graph.selected);
	const ids = $derived(graph.shown.nodes.id);
	const laid = $derived(graph.laid);

	const best = $derived(
		laid.degree.reduce((most, d, i) => (d > (laid.degree[most] ?? -1) ? i : most), 0),
	);
	const marker = $derived(selected === null ? null : (laid.idToIdx.get(selected) ?? null));

	/** The node the reader was on last, by its id, and the one the keys act on: that one for as long as it is drawn, else
	 *  the one selected, else the best connected. */
	let last = $state<string | null>(null);
	const active = $derived(
		[last, selected].find((node) => node !== null && graph.has(node)) ?? ids[best] ?? null,
	);
	/** Whether the graph is worked by its keys: only then is their node drawn as theirs, not where the pointer gave the
	 *  graph the focus. */
	let keyed = $state(false);
	const cursor = $derived(keyed && active !== null ? (laid.idToIdx.get(active) ?? null) : null);

	const route = $derived(graph.route);
	const along = $derived(route?.map((node) => laid.idToIdx.get(node) ?? -1) ?? null);
	/** The nodes' names, those of a path followed numbered in its order. */
	const names = $derived.by(() => {
		if (route === null) return graph.shown.nodes.name;
		const place = new Map(route.map((node, i) => [node, i + 1]));
		return graph.shown.nodes.name.map((name, i) => {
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

	const expanded = (node: string): boolean => graph.expansionOf(node) !== null;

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
		graph.move(node, [x * by, y * by], repeat);
	}

	/** What a screen reader hears of the active node. */
	const described = $derived.by(() => {
		if (active === null || cursor === null) return '';
		const type = typeName(graph.shown.nodes.type[cursor] ?? '');
		const grown = graph.expansionOf(active);
		return [
			names[cursor],
			...(type === '' ? [] : [type]),
			`joined to ${counted(laid.degree[cursor] ?? 0, 'node')} here`,
			...(grown ? ['expanded', ...(grown.more > 0 ? [`${grown.more} more not shown`] : [])] : []),
			...(graph.only === active ? ['shown with its neighbours alone'] : []),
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
		const step = pressed(event, keys.forward)
			? () => graph.forward()
			: pressed(event, keys.back)
				? () => graph.back()
				: null;
		const act = step ?? (active === null || cursor === null ? null : actOf(event, active, cursor));
		if (act === null) return;
		event.preventDefault();
		act();
	}
	/** `node` was picked: the other end of the paths asked for, or the node selected. */
	async function pick(node: string): Promise<void> {
		if (graph.pathFrom === null) {
			graph.select(node);
			picks?.run(node);
			return;
		}
		const followed = await graph.pathTo(node);
		if (followed !== null) onfollow?.(followed.ids, followed.what);
	}
	/** What a key does to the node the keys are on. */
	function actOf(event: KeyboardEvent, node: string, at: number): (() => void) | null {
		const on = (key: keyof GraphKeys): boolean => {
			const shortcut = keys[key];
			return shortcut !== undefined && pressed(event, shortcut);
		};
		if (on('move'))
			return () => (last = ids[towards(laid.x, laid.y, at, event.key as Arrow)] ?? node);
		if (on('nudge')) return () => nudge(node, event);
		if (on('home')) return () => (last = ids[best] ?? null);
		if (on('select')) return () => void pick(node);
		if (on('expand')) return () => void graph.toggle(node);
		if (on('narrow')) return () => graph.narrow(graph.only === node ? null : node);
		if (on('paths')) return () => graph.startPath(node);
		if (on('menu')) return () => menuAt(node);
		return null;
	}
	/** While a node or a place is being picked, Escape ends that wherever the focus is, a detail's button that began it
	 *  included, before it closes anything of the page's. */
	const picking = $derived((graph.placing ?? graph.pathFrom) !== null);
	const cancels = (node: HTMLElement): (() => void) | void => {
		if (!picking) return;
		return on(
			ownWindow(node),
			'keydown',
			(event) => {
				if (!pressed(event, keys.cancel) || controlTakes(event)) return;
				event.preventDefault();
				graph.cancelPicking();
			},
			{ capture: true },
		);
	};

	function menuAt(node: string): void {
		const at = gpu?.clientPlace(laid.idToIdx.get(node) ?? -1);
		if (at) openMenu(node, at.x, at.y);
	}

	const said = $derived(graph.said);
	/** From how long, ms, a read of a node's neighbours is said to be under way: sooner, the answer says enough. */
	const SLOW_MS = 1_000;
	/** The node whose neighbours have been read for longer than that. */
	let slow = $state<string | null>(null);
	$effect(() => {
		const { growing } = graph;
		if (growing === null) return;
		const timer = setTimeout(() => (slow = growing), SLOW_MS);
		return () => {
			clearTimeout(timer);
			slow = null;
		};
	});

	/** What all that joins the two nodes of an edge says: what runs as it does, then what runs back; and what it weighs. */
	function read(edge: number) {
		const { edges } = graph.shown;
		const ways = between(laid.edges, edge).filter((way) => way.length > 0);
		return {
			ways: ways.map((way) => {
				const rows = way.map((e) => laid.edgeRow[e]!);
				const every = (of: typeof typeOf): string => rows.map((row) => of(edges, row)).join('\n');
				const ends = {
					from: graph.nameOf(edges.source[rows[0]!]!),
					to: graph.nameOf(edges.target[rows[0]!]!),
				};
				return { ...ends, ...told(every(typeOf), every(descriptionOf), ends) };
			}),
			stands: weighed(ways.flat().reduce((sum, e) => sum + (weights[e] ?? 0), 0)),
		};
	}

	/** The keys in a line, for a screen reader reaching the graph. */
	const keysSaid = $derived(
		Object.values(keys)
			.map((key) => `${printed(key)[0]?.join(' ')}: ${key.does}.`)
			.join(' '),
	);
</script>

{#snippet key(shortcut: Shortcut)}
	<span class="ml-auto pl-4" aria-hidden="true"><Keycaps {shortcut} /></span>
{/snippet}

{#snippet note(words: string)}
	<span class="min-w-0">{words}</span>
{/snippet}

{#snippet foot()}
	<div class="min-w-0 flex-1">{@render legend?.()}</div>
	<GraphHistory {graph} {what} {keys} worded={width >= WORDED} onspent={takeFocus} />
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
			// The drawing's own buttons keep the focus they take; any other press would hand it to what is around the graph.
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
			fitBounds={graph.fitBounds}
			only={graph.only}
			{width}
			{height}
			markerIndex={marker}
			{cursor}
			{along}
			onPick={(index, at) => {
				if (graph.placing !== null) return graph.place(at);
				const node = index === null ? undefined : ids[index];
				if (node === undefined) return;
				last = node;
				void pick(node);
			}}
			onHover={onhover && ((index) => onhover(index === null ? null : (ids[index] ?? null)))}
			onOpen={graph.expands
				? (index) => {
						const node = ids[index];
						if (node !== undefined && graph.pathFrom === null) void graph.toggle(node);
					}
				: undefined}
			onMove={(index, by) => {
				const node = ids[index];
				if (node === undefined) return;
				last = node;
				graph.move(node, by);
			}}
			hanging={(index) =>
				graph.hangingOn(ids[index] ?? '').flatMap((node) => laid.idToIdx.get(node) ?? [])}
			onMenu={(index, x, y) => {
				const node = ids[index];
				if (node === undefined) return;
				last = node;
				openMenu(node, x, y);
			}}
			onfit={() => void graph.fitAsked()}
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
		{#if graph.placing !== null}
			<div class={NOTE} data-over-canvas>
				<Move class="text-primary size-3.5 shrink-0" aria-hidden="true" />
				{@render note(`Moving ${graph.nameOf(graph.placing)}: click where it should stand`)}
				<Button variant="ghost" size="xs" onclick={() => graph.cancelPicking()}>Cancel</Button>
			</div>
		{/if}
		{#if graph.pathFrom !== null}
			<div class={NOTE} data-over-canvas>
				<Route class="text-primary size-3.5 shrink-0" aria-hidden="true" />
				{@render note(
					graph.searching === null
						? `Paths from ${graph.nameOf(graph.pathFrom)}: pick where to${searched ? ', in the graph or by its search' : ' in the graph'}`
						: `Searching the paths from ${graph.nameOf(graph.pathFrom)}…`,
				)}
				<Button variant="ghost" size="xs" onclick={() => graph.cancelPicking()}>Cancel</Button>
			</div>
		{/if}
		{#if graph.only !== null}
			{@const only = graph.only}
			{@const near = graph.narrowed().length - 1}
			{@const together = `${graph.nameOf(only)} and its neighbours`}
			<div class={NOTE} data-over-canvas>
				<Focus class="text-primary size-3.5 shrink-0" aria-hidden="true" />
				{@render note(`Only ${graph.nameOf(only)} and its ${counted(near, 'neighbour')}`)}
				{#if group}<Button
						variant="ghost"
						size="xs"
						title={group.title?.(together)}
						onclick={() => group.run(graph.narrowed(), together)}>{group.label}</Button
					>{/if}
				<Button variant="ghost" size="xs" onclick={() => graph.narrow(null)}>Show all</Button>
			</div>
		{/if}
		{#if slow !== null}
			<div class={NOTE} data-over-canvas>
				{@render note(`Reading the neighbours of ${graph.nameOf(slow)}…`)}
			</div>
		{/if}
		{#if said !== null}
			<div class={NOTE} data-over-canvas>
				{#if said.kind === 'nothing'}
					{@render note(`All of ${graph.nameOf(said.id)}’s neighbours are shown`)}
				{:else if said.kind === 'full'}
					{@render note(
						`The graph draws at most ${MOST_NODES.toLocaleString()} at once: collapse some first`,
					)}
				{:else}
					<span class="text-destructive min-w-0">{said.what} {failed(said.error)}</span>
				{/if}
			</div>
		{/if}
	</div>
</div>

<DropdownMenu.Root open={menu !== null} onOpenChange={(open) => !open && (menu = null)}>
	<DropdownMenu.Content
		customAnchor={menu?.anchor}
		align="start"
		aria-label={menu ? `Acts on ${graph.nameOf(menu.node)}` : undefined}
		onCloseAutoFocus={(e) => {
			e.preventDefault();
			takeFocus(menuKeyed);
		}}
	>
		{#if menu}
			{@const { node } = menu}
			<DropdownMenu.Item class="text-xs" onSelect={() => void pick(node)}>
				<MousePointer2 /> Select {@render key(keys.select)}
			</DropdownMenu.Item>
			{#if keys.expand}
				<DropdownMenu.Item class="text-xs" onSelect={() => void graph.toggle(node)}>
					{#if expanded(node)}<Minimize2 /> Collapse{:else}<Maximize2 /> Expand{/if}
					{@render key(keys.expand)}
				</DropdownMenu.Item>
			{/if}
			<DropdownMenu.Item
				class="text-xs"
				onSelect={() => graph.narrow(graph.only === node ? null : node)}
			>
				<Focus />
				{graph.only === node ? 'Show all' : 'Neighbours only'}
				{@render key(keys.narrow)}
			</DropdownMenu.Item>
			{#if keys.paths}
				<DropdownMenu.Item class="text-xs" onSelect={() => graph.startPath(node)}>
					<Route /> Paths from here… {@render key(keys.paths)}
				</DropdownMenu.Item>
			{/if}
			<DropdownMenu.Item class="text-xs" onSelect={() => graph.startPlacing(node)}>
				<Move /> Move… {@render key(keys.nudge)}
			</DropdownMenu.Item>
			{#each acts as { title, icon: Icon, run } (title)}
				<DropdownMenu.Item class="text-xs" onSelect={() => run(node)}>
					{#if Icon}<Icon />{/if}
					{title}
				</DropdownMenu.Item>
			{/each}
		{/if}
	</DropdownMenu.Content>
</DropdownMenu.Root>
