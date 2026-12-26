<script lang="ts">
	/**
	 * A graph drawn: its nodes in their types' colours and icons, what its edges are called and stand for, its legend, and
	 * every act on a node. It draws what its {@link GraphState} holds and tells what the reader picks; it fetches nothing.
	 * It fills the box it is put in, which its graph is laid out for.
	 */
	import type { Snippet } from 'svelte';
	import { appearance } from '@ui-kit/core/appearance';
	import { observeSize } from '@ui-kit/core/element-size';
	import { cssOf } from '@workbench/gpu/categorical';
	import { gpuUnsupportedReason } from '@workbench/gpu/gpu-support';
	import type { GraphState } from './graph-state.svelte.ts';
	import { descriptionOf, typeOf, weightOf } from './graph-parts.ts';
	import { counted, relationName } from './graph-words.ts';
	import GraphCanvas, {
		type GraphAct,
		type GraphGroupAct,
		type GraphPick,
	} from './GraphCanvas.svelte';
	import GraphLegend from './GraphLegend.svelte';
	import { typeCounts, typeName, type TypeLook } from './type-icons.ts';

	let {
		graph,
		what = 'the graph',
		look = (type) => ({ name: typeName(type) }),
		weighed = (weight) => (weight > 1 ? `${counted(weight, 'relationship')} between them` : ''),
		legend: listed = true,
		empty = 'The graph is empty.',
		over,
		instead,
		failed = (error) => (error instanceof Error ? error.message : String(error)),
		...acts
	}: {
		/** The graph drawn, and what the reader did to it: one a graph, the app's to make and to keep. */
		graph: GraphState;
		/** What it draws, which tells it from another graph on the page. */
		what?: string;
		/** What a type is called, its icon and its colour. */
		look?: (type: string) => TypeLook;
		/** What the weight of all that joins two nodes says, empty for nothing worth saying. */
		weighed?: (weight: number) => string;
		/** Whether the types are listed at the graph's foot. */
		legend?: boolean;
		/** What is said while nothing is drawn. */
		empty?: string;
		/** What lies over the graph, there for as long as one is drawn. */
		over?: Snippet;
		/** What stands in the graph's place in a browser that cannot draw it, which `reason` says. */
		instead?: Snippet<[reason: string]>;
		/** What an error of the graph's source says. */
		failed?: (error: unknown) => string;
		/** Whether a search of the app's own may find a path's other end (`graph.pathTo`). */
		searched?: boolean;
		/** More of what can be done to a node, in its menu. */
		acts?: readonly GraphAct[];
		/** What pressing a node, or Enter on it, does beside selecting it: by then it is `graph.selected`. */
		pick?: GraphPick;
		/** What can be done with a node and its neighbours together, offered while the graph is narrowed to them. */
		group?: GraphGroupAct;
		/** The node under the pointer is another; null for none. */
		onhover?: (id: string | null) => void;
		/** The paths asked for were found, and the first is followed: its nodes, called `what`. */
		onfollow?: (ids: readonly string[], what: string) => void;
	} = $props();

	const drawn = $derived(graph.shown);
	/** The types drawn, the most first, each as it is shown. */
	const types = $derived(
		typeCounts(drawn.nodes.type).map(([type, count]) => {
			const { colour = graph.types.colourOf(type, appearance.dark), ...shown } = look(type);
			return { type, count, colour, ...shown };
		}),
	);
	const shownAs = $derived(new Map(types.map((each) => [each.type, each])));
	// Recoloured, not laid out again, when the theme changes.
	const nodeRgb = $derived.by(() => {
		const rgb = new Uint8Array(drawn.nodes.length * 3);
		drawn.nodes.type.forEach((type, i) => {
			const { r, g, b } = shownAs.get(type)!.colour;
			rgb.set([r, g, b], i * 3);
		});
		return rgb;
	});
	const icons = $derived(
		types.some(({ icon }) => icon !== undefined)
			? drawn.nodes.type.map((type) => shownAs.get(type)!.icon)
			: null,
	);
	const relations = $derived(
		Array.from(graph.laid.edgeRow, (e) =>
			relationName(typeOf(drawn.edges, e), descriptionOf(drawn.edges, e)),
		),
	);
	const weights = $derived(Float64Array.from(graph.laid.edgeRow, (e) => weightOf(drawn.edges, e)));
	const shown = $derived(
		graph.isolated === null
			? null
			: Uint8Array.from(drawn.nodes.type, (type) => (type === graph.isolated ? 1 : 0)),
	);

	// The box's own shape, read when a graph is laid out, so that a detail just opened beside it counts.
	let box = $state<HTMLElement | null>(null);
	$effect(() => {
		graph.measure = () => (box ? { width: box.clientWidth, height: box.clientHeight } : undefined);
	});
	let size = $state.raw({ width: 0, height: 0 });

	// Whether this browser can draw it: probed once, `undefined` until that answers.
	let gpuReason = $state<string | null | undefined>(undefined);
	void gpuUnsupportedReason().then((reason) => (gpuReason = reason));
</script>

<div
	bind:this={box}
	class="absolute inset-0"
	{@attach observeSize((width, height) => (size = { width, height }))}
>
	{#if gpuReason}
		{#if instead}{@render instead(gpuReason)}{:else}
			<div
				class="flex h-full flex-col items-center justify-center gap-1 px-6 text-center text-sm"
				role="status"
			>
				<span class="text-destructive">{gpuReason}</span>
				<span class="text-muted-foreground">The graph is drawn with WebGPU.</span>
			</div>
		{/if}
	{:else if size.width > 0 && size.height > 0 && drawn.nodes.length > 0 && gpuReason === null}
		<GraphCanvas
			{...acts}
			{...size}
			{graph}
			{what}
			typeName={(type) => shownAs.get(type)?.name ?? ''}
			{failed}
			{icons}
			{relations}
			{weights}
			{weighed}
			{nodeRgb}
			{shown}
		>
			{#snippet legend()}
				{#if listed}
					<GraphLegend
						entries={types.map(({ colour, name, ...of }) => ({
							...of,
							name: name || '(none)',
							color: cssOf(colour),
						}))}
						isolated={graph.isolated}
						onisolate={(type) => (graph.isolated = type)}
					/>
				{/if}
			{/snippet}
		</GraphCanvas>
		{@render over?.()}
	{:else}
		<div class="text-muted-foreground grid h-full place-items-center text-sm" role="status">
			{gpuReason === undefined ? 'Reading the graph…' : empty}
		</div>
	{/if}
</div>
