<script lang="ts">
	// The zoom cluster that floats over a canvas (bottom right): zoom out, the scale, zoom in, fit and, for a picture,
	// actual size. It drives whatever view it is handed: the player's viewer, the labeling canvas, the atlas or the graph.
	import { Maximize, ZoomIn, ZoomOut } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { cn } from '@ui-kit/core/utils';
	import type { Zoomable } from '#lib/gpu/zoom.ts';

	let {
		target,
		keys = true,
		class: className,
	}: {
		target: Zoomable;
		/** Whether the picture's zoom keys (+ − 0 1) are its own where it is, so each title names its key; on a recording's
		 *  frame those keys move in time, and the titles name none. */
		keys?: boolean;
		class?: string;
	} = $props();

	const key = (k: string): string => (keys ? ` (${k})` : '');

	const percent = $derived(`${Math.round(target.scale * 100)}%`);
</script>

<div
	class={cn(
		'border-border bg-card/90 text-card-foreground pointer-events-auto absolute right-2 bottom-2 z-10 flex items-center gap-0.5 rounded-lg border p-1 shadow-sm backdrop-blur',
		className,
	)}
	role="toolbar"
	aria-label="Zoom"
	data-testid="zoom-controls"
	data-over-canvas
>
	<Button
		variant="ghost"
		size="icon-xs"
		title={`Zoom out${key('−')}`}
		aria-label="Zoom out"
		onclick={() => target.zoomOut()}
	>
		<ZoomOut class="size-4" />
	</Button>
	<output
		class="text-muted-foreground min-w-11 text-center text-xs tabular-nums"
		aria-label="Zoom level"
		data-testid="zoom-level">{percent}</output
	>
	<Button
		variant="ghost"
		size="icon-xs"
		title={`Zoom in${key('+')}`}
		aria-label="Zoom in"
		onclick={() => target.zoomIn()}
	>
		<ZoomIn class="size-4" />
	</Button>
	<div class="bg-border mx-0.5 h-4 w-px" aria-hidden="true"></div>
	<Button
		variant="ghost"
		size="icon-xs"
		title={`Fit to view${key('0')}`}
		aria-label="Fit to view"
		onclick={() => target.resetView()}
	>
		<Maximize class="size-4" />
	</Button>
	{#if target.actualSize}
		<Button
			variant="ghost"
			size="xs"
			class="px-1.5 text-xs tabular-nums"
			title={`Actual size, 100%${key('1')}`}
			aria-label="Actual size"
			onclick={() => target.actualSize?.()}
		>
			1:1
		</Button>
	{/if}
</div>
