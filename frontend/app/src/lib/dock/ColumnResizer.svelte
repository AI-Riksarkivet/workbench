<script lang="ts">
	/**
	 * The handle at a table head's right edge: a drag sets the column's width, a double click gives it back the width it
	 * needs. The width follows the pointer at one write a frame of the window the table is drawn in, since a pointer moves
	 * more often than a page is drawn and each write lays the whole table out. For the pointer alone: a width is a
	 * convenience, and every value is read whole in Row.
	 */
	import { frameIn } from '@ui-kit/core/element-size';

	const LEAST_PX = 60;

	let {
		label,
		onwidth,
	}: {
		/** The column's name, for the handle's. */
		label: string;
		/** Called while the handle is dragged with the width so far, `settled` as it is let go; null gives the width back. */
		onwidth: (width: number | null, settled: boolean) => void;
	} = $props();

	let drag = $state.raw<{ from: number; width: number } | null>(null);
	let at = 0;
	let cancel: (() => void) | null = null;

	const width = (): number =>
		drag === null ? 0 : Math.max(LEAST_PX, Math.round(drag.width + at - drag.from));

	function down(e: PointerEvent & { currentTarget: HTMLElement }): void {
		const head = e.currentTarget.closest('th');
		if (!head) return;
		// Neither a selection of the head's text nor a press on it.
		e.preventDefault();
		e.stopPropagation();
		at = e.clientX;
		drag = { from: e.clientX, width: head.getBoundingClientRect().width };
		e.currentTarget.setPointerCapture(e.pointerId);
	}

	function move(e: PointerEvent & { currentTarget: HTMLElement }): void {
		if (drag === null) return;
		at = e.clientX;
		cancel ??= frameIn(e.currentTarget, () => {
			cancel = null;
			if (drag !== null) onwidth(width(), false);
		});
	}

	function up(e: PointerEvent & { currentTarget: HTMLElement }): void {
		if (drag === null) return;
		cancel?.();
		cancel = null;
		if (e.currentTarget.hasPointerCapture(e.pointerId))
			e.currentTarget.releasePointerCapture(e.pointerId);
		// Where the pointer was last seen: a cancelled press carries no place of its own.
		const settled = width();
		drag = null;
		onwidth(settled, true);
	}
</script>

<button
	type="button"
	tabindex={-1}
	aria-label="Resize {label} column"
	title="Drag to set the column’s width; double-click to give it back"
	onpointerdown={down}
	onpointermove={move}
	onpointerup={up}
	onpointercancel={up}
	onclick={(e) => e.stopPropagation()}
	ondblclick={(e) => {
		e.preventDefault();
		e.stopPropagation();
		onwidth(null, true);
	}}
	class={[
		'hover:bg-primary/50 absolute top-0 right-0 z-[1] h-full w-1.5 cursor-col-resize transition-colors',
		drag === null ? 'bg-transparent' : 'bg-primary/60',
	]}
></button>
