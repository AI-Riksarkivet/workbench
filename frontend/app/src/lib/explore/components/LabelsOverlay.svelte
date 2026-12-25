<script lang="ts">
	/**
	 * What lies over the Player's picture or frame while labels are shown on it: each label's class by its shape, and
	 * beside the pointer what the label under it says. Neither takes the pointer: the picture pans and zooms as ever.
	 */
	import PointerCard from '#lib/gpu/PointerCard.svelte';
	import NameChips from '#lib/labels/NameChips.svelte';
	import { labelAt, type DrawnLabels } from '#lib/explore/drawn-labels.ts';
	import type { LabelsOnPicture } from '#lib/explore/labels-on-picture.svelte.ts';
	import LabelFacts from './LabelFacts.svelte';

	let {
		picture,
		drawn,
		colours,
	}: {
		picture: LabelsOnPicture;
		drawn: readonly DrawnLabels[];
		colours: ReadonlyMap<string, string>;
	} = $props();

	const pointed = $derived(picture.pointed);
	const said = $derived(pointed ? labelAt(drawn, pointed) : null);
	const never = (): boolean => false;
</script>

{#each picture.chips as { table, chips } (table)}
	<NameChips
		{chips}
		zoom={picture.view.zoom}
		panX={picture.view.panX}
		panY={picture.view.panY}
		interactive={false}
		selected={never}
		wheelTarget={picture.wheelTarget}
		onpick={() => {}}
	/>
{/each}
{#if pointed && said}
	<PointerCard
		x={pointed.x}
		y={pointed.y}
		mark={pointed.mark}
		within={picture.view}
		data-testid="label-card"
	>
		<div class="p-2.5"><LabelFacts drawn={said.drawn} label={said.label} {colours} /></div>
	</PointerCard>
{/if}
