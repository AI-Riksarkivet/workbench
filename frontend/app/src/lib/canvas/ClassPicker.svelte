<script lang="ts">
	// The class picker, opened at a region just drawn or asked to be relabelled: the task's classes that region may take
	// (`ClassList.svelte`). Keyboard first: a digit picks its class, typing narrows the list, the arrows
	// move through it and Enter picks; it opens on the class picked last. Escape closes it, which for a region just drawn
	// on a task with closed classes undoes the drawing (`controller.dismissPicker`). A press outside picks nothing and
	// closes it the same way.
	import { untrack } from 'svelte';
	import { observeSize } from '@ui-kit/core/element-size';
	import ClassList from './ClassList.svelte';
	import type { AnnotatorController } from './controller.svelte.ts';

	let {
		controller,
		anchor,
		onclose,
	}: {
		controller: AnnotatorController;
		/** Where the picker opens, in CSS pixels within its positioned container: by the region's corner. */
		anchor: { x: number; y: number; width: number; height: number };
		/** After it closes, with or without a class: focus goes back to what was being labelled. */
		onclose?: () => void;
	} = $props();

	const open = $derived(controller.picker);
	const row = $derived(open ? controller.rows.find((r) => r.index === open.index) : undefined);

	function pick(name: string): void {
		controller.pickClass(name);
		onclose?.();
	}

	// Placed beside the region, kept inside its container: to the region's right when there is room, else its left.
	let box = $state<HTMLDivElement | null>(null);
	const WIDTH = 288;
	const left = $derived.by(() => {
		const host = box?.parentElement?.clientWidth ?? 0;
		const right = anchor.x + anchor.width + 8;
		if (host === 0 || right + WIDTH <= host) return right;
		return Math.max(4, anchor.x - WIDTH - 8);
	});
	/** The tallest it has been since it opened: a branch opened near the foot moves it up, and a list that typing narrows
	 *  leaves its field where it is. */
	let height = $state(0);
	const top = $derived.by(() => {
		const host = box?.parentElement?.clientHeight ?? 0;
		if (host === 0) return anchor.y;
		return Math.max(4, Math.min(anchor.y, host - height - 4));
	});
</script>

{#if open && controller.classesForRow(open.index).length > 0}
	<!-- A press anywhere else on the canvas closes the picker without a class. -->
	<button
		type="button"
		class="absolute inset-0 z-20 cursor-default"
		aria-label="Close the class picker"
		tabindex="-1"
		onclick={() => {
			controller.dismissPicker();
			onclose?.();
		}}
	></button>
	<div
		bind:this={box}
		{@attach (node) => {
			height = 0;
			return observeSize(
				(_, now) =>
					(height = Math.max(
						untrack(() => height),
						now,
					)),
			)(node);
		}}
		class="bg-popover text-popover-foreground shadow-float absolute z-30 flex w-72 flex-col overflow-hidden rounded-lg"
		style:left={`${left}px`}
		style:top={`${top}px`}
		role="dialog"
		aria-label="Pick a class"
		tabindex="-1"
		data-testid="class-picker"
		onkeydown={(e) => {
			// No key of the picker's is the canvas's.
			e.stopPropagation();
			if (e.key !== 'Escape') return;
			e.preventDefault();
			controller.dismissPicker();
			onclose?.();
		}}
	>
		<ClassList
			choice={controller.choice}
			colours={controller.classColour}
			current={row?.label ?? ''}
			onpick={pick}
			foot="Enter picks · Esc {open.reason === 'drawn' && !controller.allowsUnlabelled
				? `discards the ${row?.shape === 'text' ? 'span' : 'region'}`
				: 'leaves it as it is'}"
		/>
	</div>
{/if}
