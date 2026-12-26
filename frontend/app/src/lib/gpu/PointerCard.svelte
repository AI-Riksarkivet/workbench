<script lang="ts">
	/** The card beside the pointer that says what it is on, over a canvas and kept inside it. It takes no pointer itself, so
	 *  the canvas under it is still the one pointed at. */
	import type { Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';
	import { observeSize } from '@ui-kit/core/element-size';
	import { cardClear, cardPlace, type MarkBox } from './pointer-card.ts';

	let {
		x,
		y,
		within,
		along = null,
		mark = null,
		children,
		...rest
	}: {
		/** Where the pointer is, CSS px from the canvas's top left. */
		x: number;
		y: number;
		/** The canvas's own size. */
		within: { width: number; height: number };
		/** The way the line under the pointer runs, which the card then stands beside. */
		along?: readonly [x: number, y: number] | null;
		/** The box of the mark under the pointer, which the card then leaves to be seen. */
		mark?: MarkBox | null;
		children: Snippet;
	} & HTMLAttributes<HTMLDivElement> = $props();

	const WIDTH = 256;
	let height = $state(0);
	const place = $derived(
		mark === null
			? cardPlace({ x, y }, { width: WIDTH, height }, within, along)
			: cardClear({ x, y }, { width: WIDTH, height }, within, mark),
	);
</script>

<div
	{...rest}
	class="border-border bg-popover text-popover-foreground pointer-events-none absolute z-20 flex flex-col overflow-hidden rounded-lg border text-xs shadow-md"
	style:width="{WIDTH}px"
	style:left="{place.x}px"
	style:top="{place.y}px"
	{@attach observeSize((_, h) => (height = h))}
>
	{@render children()}
</div>
