<script lang="ts">
	// Between-ITEM navigation — the label stream, floating over the canvas with its other overlays.
	//
	// Anchors, not buttons-with-goto: a stream hop is a navigation to a real URL, so it must be
	// middle-clickable, copyable and restorable by reload — the canvas is URL-driven throughout.
	import { ChevronLeft, ChevronRight } from '@lucide/svelte';
	import { goto } from '$app/navigation';
	import { keyIsTaken } from '#lib/shell/key-owner.ts';
	import { pressed } from '#lib/shell/shortcuts.svelte.ts';
	import { WALK_KEYS } from './canvas-keys.ts';
	import { Button } from '@ui-kit/core/button';

	import type { StreamPosition } from './task-stream.ts';

	let { stream, label = 'Your labeling queue' }: { stream: StreamPosition; label?: string } =
		$props();

	/** Page Up and Page Down step to the previous and next item, from anywhere but a control that takes them
	 *  (`key-owner.ts`). */
	function onKeydown(e: KeyboardEvent): void {
		const on = pressed(e, WALK_KEYS.next);
		if ((!on && !pressed(e, WALK_KEYS.previous)) || e.defaultPrevented) return;
		if (keyIsTaken(e)) return;
		const to = on ? stream.nextHref : stream.prevHref;
		if (!to) return;
		e.preventDefault();
		// oxlint-disable-next-line svelte/no-navigation-without-resolve -- the stream's hrefs are resolved (`linkWith`)
		void goto(to);
	}
</script>

<svelte:window onkeydown={onKeydown} />

{#if stream.active}
	<nav
		class="border-border bg-card/90 text-card-foreground pointer-events-auto absolute top-2 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-lg border p-1 shadow-sm backdrop-blur"
		aria-label={label}
		data-testid="task-stream-nav"
	>
		<!-- A boundary is a DISABLED control, not a missing one: the arrow keeps its place so the
		     control does not resize as you walk the queue, and "you are at the end" is visible rather
		     than inferred from a gap. `Button href=` renders an anchor; with no href it renders a real
		     disabled <button>, which is why the boundary case is spelled as an absent href. -->
		{#if stream.prevHref}
			<Button
				variant="ghost"
				size="icon-xs"
				href={stream.prevHref}
				aria-label="Previous item"
				data-testid="task-stream-prev"
			>
				<ChevronLeft class="size-4" />
			</Button>
		{:else}
			<Button variant="ghost" size="icon-xs" disabled aria-label="This is the first item">
				<ChevronLeft class="size-4" />
			</Button>
		{/if}

		<!-- Named "item", not a bare fraction: the page control below reads `3 / 12` too, and two
		     unlabelled fractions on one canvas is the ambiguity this control exists to remove. -->
		<span class="text-muted-foreground px-1 text-xs tabular-nums">
			item {stream.position} / {stream.total}
		</span>

		{#if stream.nextHref}
			<Button
				variant="ghost"
				size="icon-xs"
				href={stream.nextHref}
				aria-label="Next item"
				data-testid="task-stream-next"
			>
				<ChevronRight class="size-4" />
			</Button>
		{:else}
			<Button variant="ghost" size="icon-xs" disabled aria-label="This is the last item">
				<ChevronRight class="size-4" />
			</Button>
		{/if}
	</nav>
{/if}
