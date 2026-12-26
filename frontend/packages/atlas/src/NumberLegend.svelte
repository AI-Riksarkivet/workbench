<script lang="ts">
	/** The scale of the number the points are coloured by. */
	import { numberWords, SCALE, type Range } from './atlas-numbers.ts';

	let { title, range }: { title: string; range: Range } = $props();
	const { lo, hi } = $derived(range);
	const words = $derived(numberWords((hi - lo) / 32, Math.max(Math.abs(lo), Math.abs(hi))));
</script>

<div
	class="over-canvas absolute top-1 right-3 flex flex-col gap-1 p-1 text-xs"
	aria-label="Colour scale"
	data-over-canvas
>
	<span class="text-muted-foreground font-medium">{title}</span>
	<span class="block h-2 w-40 rounded-full" style:background={SCALE}></span>
	<span class="text-muted-foreground flex justify-between tabular-nums"
		><span>{words(lo)}</span><span>{words(hi)}</span></span
	>
</div>
