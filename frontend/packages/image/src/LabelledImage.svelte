<script lang="ts">
	/**
	 * A picture, or a film's frames, with labels over it: the image stage, each label's class by its shape, and beside the
	 * pointer what the app says of the label under it. The picture pans and zooms as ever. One that did not load is said
	 * here, with a Try again.
	 */
	import { untrack, type ComponentProps, type Snippet } from 'svelte';
	import PointerCard from '@workbench/gpu/PointerCard.svelte';
	import type { ImageLabels, LabelAt, PointedLabel } from './image-labels.svelte.ts';
	import NameChips from './labels/NameChips.svelte';
	import ImageStage, { type ImageStageContext } from './stage/ImageStage.svelte';

	let {
		labels,
		said,
		onpick,
		onready,
		onviewport,
		loading = $bindable(true),
		children,
		...stage
	}: Omit<ComponentProps<typeof ImageStage>, 'current' | 'saysFailure'> & {
		/** The labels, kept by the app, which draws them (`labels.draw`). Others handed in their place, another page's,
		 *  are shown in their stead. */
		labels: ImageLabels;
		/** What is said of the label pointed at, in a card beside the pointer; without it there is no card. */
		said?: Snippet<[PointedLabel]>;
		/** What pressing a label does beside selecting it, null being a press beside them all; without it none can be
		 *  pressed. */
		onpick?: (label: LabelAt | null) => void;
	} = $props();

	$effect(() => {
		const to = labels;
		const told = onpick;
		const tell = told ? (label: LabelAt | null) => told(label) : null;
		to.onpick = tell;
		return () => {
			// Another viewer may show them by now, and be the one told.
			if (to.onpick === tell) to.onpick = null;
		};
	});

	/** The stage, while it stands, and whether it draws the picture asked for: the labels are that one's, so they are over
	 *  no other, neither while it is on its way nor where it does not come. */
	let stand = $state.raw<ImageStageContext | null>(null);
	let current = $state(false);
	let away: (() => void) | null = null;
	$effect(() => {
		const over = labels;
		const on = stand;
		if (on === null || !current) return;
		away = untrack(() => over.attach(on));
		return away;
	});
	const { pointed, view } = $derived(labels);
</script>

<ImageStage
	{...stage}
	bind:loading
	bind:current
	saysFailure
	onready={(context) => {
		stand = context;
		const done = onready?.(context);
		return () => {
			done?.();
			// The stage goes now, and an effect would let go of it only later.
			away?.();
			stand = null;
		};
	}}
	onviewport={(bounds) => {
		labels.moved(bounds);
		onviewport?.(bounds);
	}}
>
	{#each labels.chips as { key, chips } (key)}
		<NameChips
			{chips}
			zoom={view.zoom}
			panX={view.panX}
			panY={view.panY}
			interactive={onpick !== undefined}
			selected={(row) => labels.selected?.key === key && labels.selected.row === row}
			wheelTarget={labels.wheelTarget}
			onpick={(row) => labels.pick({ key, row })}
		/>
	{/each}
	{#if pointed && said}
		<PointerCard
			x={pointed.x}
			y={pointed.y}
			mark={pointed.mark}
			within={view}
			data-testid="label-card"
		>
			<div class="p-2.5">{@render said(pointed)}</div>
		</PointerCard>
	{/if}
	{@render children?.()}
</ImageStage>
