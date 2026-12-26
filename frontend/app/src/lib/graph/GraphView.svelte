<script lang="ts">
	/**
	 * A part of the dataset's knowledge graph drawn, with what every drawing of it has: its nodes in their types' colours and
	 * icons, what its edges are called and stand for, and the legend. The Graph panel draws the part the reader explores
	 * (`#lib/graph/graph-explorer.svelte.ts`), the Query panel the part an answer names (`#lib/query/drawing.svelte.ts`).
	 * It fills the box it is put in, which its graph is laid out for.
	 */
	import type { ComponentProps } from 'svelte';
	import { appearance } from '@ui-kit/core/appearance';
	import { counted } from '#lib/dock/panel-footer.ts';
	import { observeSize } from '@ui-kit/core/element-size';
	import { cssOf } from '@workbench/gpu/categorical';
	import { gpuUnsupportedReason } from '@workbench/gpu/gpu-support';
	import { shapeOf } from './force-layout.ts';
	import { relationName } from './graph-words.ts';
	import type { GraphSteps } from './graph-steps.svelte.ts';
	import GraphCanvas from './GraphCanvas.svelte';
	import GraphLegend from './GraphLegend.svelte';
	import { typeColours, typeCounts, typeLook } from './type-icons.ts';

	let {
		steps,
		empty,
		instead,
		...acts
	}: {
		steps: GraphSteps;
		/** What is said while nothing is drawn. */
		empty: string;
		/** What works without the drawing, for a browser that cannot make it. */
		instead: string;
	} & Pick<
		ComponentProps<typeof GraphCanvas>,
		'what' | 'selected' | 'onselect' | 'onaround' | 'onopen' | 'onrows'
	> = $props();

	const drawn = $derived(steps.shown);
	const colourOf = $derived(typeColours(steps.types, appearance.dark));
	// Recoloured, not laid out again, when the theme changes.
	const nodeRgb = $derived.by(() => {
		const rgb = new Uint8Array(drawn.nodes.length * 3);
		drawn.nodes.type.forEach((type, i) => {
			const { r, g, b } = colourOf(type);
			rgb.set([r, g, b], i * 3);
		});
		return rgb;
	});
	const icons = $derived(drawn.nodes.type.map((type) => typeLook(type).icon));
	const relations = $derived(
		Array.from(steps.laid.edgeRow, (e) =>
			relationName(drawn.edges.type[e] ?? '', drawn.edges.description[e] ?? ''),
		),
	);
	const weights = $derived(
		Float64Array.from(steps.laid.edgeRow, (e) => drawn.edges.weight[e] ?? 1),
	);
	/** An edge weighs as many relationships as run from its one entity to its other. */
	const weighed = (weight: number): string =>
		weight > 1 ? `${counted(weight, 'relationship')} between them` : '';
	const types = $derived(
		typeCounts(drawn.nodes.type).map(([type, count]) => ({
			type,
			...typeLook(type),
			count,
			color: cssOf(colourOf(type)),
		})),
	);
	const shown = $derived(
		steps.isolated === null
			? null
			: Uint8Array.from(drawn.nodes.type, (type) => (type === steps.isolated ? 1 : 0)),
	);

	// The box's own shape, read when a graph is laid out, so that a detail just opened beside it counts.
	let box = $state<HTMLElement | null>(null);
	$effect(() => {
		steps.measure = () => (box ? shapeOf(box.clientWidth, box.clientHeight) : undefined);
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
		<div
			class="flex h-full flex-col items-center justify-center gap-1 px-6 text-center text-sm"
			role="status"
		>
			<span class="text-destructive">{gpuReason}</span>
			<span class="text-muted-foreground">The graph is drawn with WebGPU. {instead}</span>
		</div>
	{:else if size.width > 0 && size.height > 0 && drawn.nodes.length > 0 && gpuReason === null}
		<GraphCanvas
			{...acts}
			{...size}
			{steps}
			typeOf={(type) => typeLook(type).name}
			{icons}
			{relations}
			{weights}
			{weighed}
			{nodeRgb}
			{shown}
		>
			{#snippet legend()}
				<GraphLegend
					entries={types}
					isolated={steps.isolated}
					onisolate={(type) => (steps.isolated = type)}
				/>
			{/snippet}
		</GraphCanvas>
	{:else}
		<div class="text-muted-foreground grid h-full place-items-center text-sm" role="status">
			{gpuReason === undefined ? 'Reading the graph…' : empty}
		</div>
	{/if}
</div>
