<script lang="ts">
	/**
	 * A maximized map (the atlas, the tree) and what was chosen on it: the map alone until something is, then a pane
	 * beside it (the item a point opened, a topic's rows) and a pane under both (the rows of a selection), each with a
	 * close, and a divider whose place is kept. The map is the same one throughout: a pane opening or closing only makes it
	 * smaller or larger, so its points, its camera and its selection stay (`@ui-kit/core`'s split always holds two panes,
	 * and taking the map in and out of one would mount it afresh).
	 */
	import { untrack, type Snippet } from 'svelte';
	import { X } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { observeSize, ownWindow } from '@ui-kit/core/element-size';

	interface Pane {
		title: string;
		content: Snippet;
		/** What stands in the pane's header beside its title. */
		tools?: Snippet;
		/** Close the pane, from its header; none where the content has a header and a close of its own. */
		onclose?: () => void;
	}

	let {
		map,
		beside = null,
		under = null,
		storageKey,
	}: { map: Snippet; beside?: Pane | null; under?: Pane | null; storageKey: string } = $props();

	const id = $props.id();
	/** The least the map keeps each way, and the least a pane is, CSS px. */
	const MAP = { x: 360, y: 220 };
	const PANE = { x: 300, y: 140 };

	type Axis = 'x' | 'y';
	/** Each pane's share of the whole, as the reader left it. */
	const kept = (axis: Axis): number => {
		const at = Number(localStorage.getItem(`${storageKey}-${axis}`));
		return at > 0 && at < 1 ? at : 0.34;
	};
	const share = $state<Record<Axis, number>>(untrack(() => ({ x: kept('x'), y: kept('y') })));

	let whole = $state<Record<Axis, number>>({ x: 0, y: 0 });
	const sizeOf = (axis: Axis): number =>
		Math.max(PANE[axis], Math.min(whole[axis] - MAP[axis], share[axis] * whole[axis]));

	function set(axis: Axis, px: number): void {
		if (whole[axis] === 0) return;
		const most = whole[axis] - MAP[axis];
		share[axis] = Math.max(PANE[axis], Math.min(most, px)) / whole[axis];
		localStorage.setItem(`${storageKey}-${axis}`, share[axis].toFixed(3));
	}

	/** Drag a divider: the pane grows as the pointer moves away from it, once a frame of the window it is in. */
	function drag(axis: Axis, event: PointerEvent): void {
		const handle = event.currentTarget as HTMLElement;
		const view = ownWindow(handle);
		const at = (e: PointerEvent): number => (axis === 'x' ? e.clientX : e.clientY);
		const [from, size] = [at(event), sizeOf(axis)];
		let to = from;
		let frame = 0;
		handle.setPointerCapture(event.pointerId);
		event.preventDefault();
		const move = (e: PointerEvent): void => {
			to = at(e);
			frame ||= view.requestAnimationFrame(() => {
				frame = 0;
				set(axis, size + from - to);
			});
		};
		handle.addEventListener('pointermove', move);
		handle.addEventListener(
			'lostpointercapture',
			() => handle.removeEventListener('pointermove', move),
			{
				once: true,
			},
		);
	}

	function step(axis: Axis, event: KeyboardEvent): void {
		const [grow, shrink] = axis === 'x' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
		if (event.key !== grow && event.key !== shrink) return;
		event.preventDefault();
		set(axis, sizeOf(axis) + (event.key === grow ? 24 : -24));
	}
</script>

<!-- A divider looks and is found as the design system's split's is: a hairline, and a grip in the control edge's
     colour. -->
{#snippet divider(axis: Axis, label: string, area: string)}
	<button
		type="button"
		aria-label={label}
		title="Drag to resize"
		class={[
			'group focus-visible:bg-ring relative flex touch-none items-center justify-center outline-none',
			axis === 'x' ? 'cursor-col-resize' : 'cursor-row-resize',
		]}
		style:grid-area={area}
		onpointerdown={(e) => drag(axis, e)}
		onkeydown={(e) => step(axis, e)}
	>
		<span
			class={[
				'bg-border group-hover:bg-foreground group-focus-visible:bg-primary-foreground pointer-events-none absolute transition-colors',
				axis === 'x' ? 'inset-y-0 left-1/2 w-px' : 'inset-x-0 top-1/2 h-px',
			]}
		></span>
		<span
			class={[
				'bg-field-line group-hover:bg-foreground group-focus-visible:bg-primary-foreground pointer-events-none relative rounded-full transition-colors',
				axis === 'x' ? 'h-6 w-1' : 'h-1 w-6',
			]}
		></span>
	</button>
{/snippet}

{#snippet pane(name: string, { title, content, tools, onclose }: Pane)}
	{#if onclose}
		<section
			class="bg-card flex min-h-0 min-w-0 flex-col"
			style:grid-area={name}
			aria-labelledby="{name}-{id}"
		>
			<header class="flex h-9 shrink-0 items-center gap-2 px-3 text-xs">
				<h3 id="{name}-{id}" class="text-foreground font-medium">{title}</h3>
				<div class="ml-auto flex items-center gap-1">
					{@render tools?.()}
					<Button
						variant="ghost"
						size="icon-xs"
						aria-label="Close {title}"
						title="Close"
						onclick={onclose}><X /></Button
					>
				</div>
			</header>
			<div class="cut-lines min-h-0 flex-1 overflow-auto">{@render content()}</div>
		</section>
	{:else}
		<div class="min-h-0 min-w-0" style:grid-area={name}>{@render content()}</div>
	{/if}
{/snippet}

<div
	class="grid h-full min-h-0"
	style:grid-template-areas="'map across beside' 'down down down' 'under under under'"
	style:grid-template-columns="minmax(0, 1fr) {beside ? `6px ${sizeOf('x')}px` : '0 0'}"
	style:grid-template-rows="minmax(0, 1fr) {under ? `6px ${sizeOf('y')}px` : '0 0'}"
	{@attach observeSize((x, y) => (whole = { x, y }))}
>
	<div class="min-h-0 min-w-0 overflow-hidden" style:grid-area="map">{@render map()}</div>
	{#if beside}
		{@render divider('x', `Resize ${beside.title}`, 'across')}
		{@render pane('beside', beside)}
	{/if}
	{#if under}
		{@render divider('y', `Resize ${under.title}`, 'down')}
		{@render pane('under', under)}
	{/if}
</div>
