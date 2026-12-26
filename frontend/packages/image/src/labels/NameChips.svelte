<script lang="ts">
	// The name chips over a picture's labels (`docs/design/renderer.md` §2.4): pooled DOM, at most 256, chosen by the
	// layer of shapes (`AnnotationLayer.nameChips`), none over another or over the selected shapes and their handles.
	// Each sits above the top left of its box in image units, placed by the view's zoom and pan through three custom
	// properties of the box that holds them, so a pan or a zoom writes those three and no chip. A chip is a hit target
	// for its row while the select tool is chosen and no press on the stage is held (a drag or a resize passes over
	// chips); a list beside the picture, the app's, is the keyboard's and a screen reader's way to a row, so the chips are
	// hidden from the accessibility tree and a press on one never takes focus (`ChipButton`'s `focusable={false}`). A
	// wheel over a chip zooms the stage as it would beside it. Each chip is `@ui-kit/core`'s `ChipButton`, its height and text size the
	// ones the layer places it by (`CHIP_HEIGHT_PX`) and `chip-width.ts` measures it at (`CHIP_FONT_PX`), its most width
	// `chip-width.ts`'s too; the chip of a selected row is drawn selected.
	import { ChipButton } from '@ui-kit/core/chip';
	import { CHIP_GAP_PX, CHIP_HEIGHT_PX, type NameChip } from './AnnotationLayer.ts';
	import { CHIP_FONT_PX } from './chip-width.ts';

	let {
		chips,
		zoom,
		panX,
		panY,
		interactive,
		selected,
		wheelTarget,
		onpick,
	}: {
		chips: readonly NameChip[];
		/** The view: CSS pixels an image unit, and where the picture's origin is, in CSS pixels. */
		zoom: number;
		panX: number;
		panY: number;
		/** Whether a chip takes the pointer: only while the select tool is chosen, so a drawing tool draws over one. */
		interactive: boolean;
		/** Whether row `row` is selected: its chip is drawn selected. */
		selected: (row: number) => boolean;
		/** The element the stage's wheel zoom listens on, and the stage's presses land on. */
		wheelTarget: HTMLElement | null;
		onpick: (row: number) => void;
	} = $props();

	/** Whether a press that began on the stage is held: a drag or a resize, which no chip may take. */
	let pressing = $state(false);

	/** Above the top left of the chip's box, wherever the view is. */
	const place = (chip: NameChip): string =>
		`translate(calc(var(--px) + ${chip.x}px * var(--z)), calc(var(--py) + ${chip.y}px * var(--z) - 100% - ${CHIP_GAP_PX}px))`;

	function onwheel(e: WheelEvent): void {
		if (wheelTarget === null) return;
		e.preventDefault();
		wheelTarget.dispatchEvent(new WheelEvent(e.type, e));
	}
</script>

<!-- In the capture phase, before the stage's own handlers, which may stop a press's events from bubbling. A press ends
     with its release, its cancel, its pointer capture lost, or the window losing focus (a release there is never seen). -->
<svelte:window
	onpointerdowncapture={(e) => {
		if (wheelTarget !== null && e.target === wheelTarget) pressing = true;
	}}
	onpointerupcapture={() => (pressing = false)}
	onpointercancelcapture={() => (pressing = false)}
	onlostpointercapturecapture={() => (pressing = false)}
	onblur={() => (pressing = false)}
/>

<div
	class="pointer-events-none absolute inset-0 z-10 overflow-hidden"
	style:--z={zoom}
	style:--px="{panX}px"
	style:--py="{panY}px"
	aria-hidden="true"
	data-testid="name-chips"
>
	{#each chips as chip (chip.row)}
		<ChipButton
			label={chip.text}
			focusable={false}
			selected={selected(chip.row)}
			class={[
				'absolute top-0 left-0 max-w-40',
				{ 'pointer-events-auto': interactive && !pressing },
			]}
			style="height: {CHIP_HEIGHT_PX}px; font-size: {CHIP_FONT_PX}px; transform: {place(chip)}"
			data-testid="name-chip"
			data-row={chip.row}
			onclick={() => onpick(chip.row)}
			{onwheel}
		/>
	{/each}
</div>
