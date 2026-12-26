<script lang="ts">
	/** A time strip's zoom: closer, further out, and the whole recording. Each says when the strip can go no further its way,
	 *  and keeps its place among the tab stops then. */
	import { Expand, ZoomIn, ZoomOut } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import type TimeStrip from './TimeStrip.svelte';

	let {
		strip,
		closest,
		whole = false,
		at,
		'data-testid': testid,
	}: {
		strip: ReturnType<typeof TimeStrip> | null;
		/** Whether it shows no closer, and whether it shows the whole recording: `TimeStrip`'s to say (`closest`, `whole`). */
		closest: boolean;
		whole?: boolean;
		/** The moment a zoom keeps where it is, in seconds. */
		at: number;
		'data-testid'?: string;
	} = $props();
</script>

<Button
	variant="ghost"
	size="icon-xs"
	aria-label={closest
		? 'Zoom in on the time line: this is the closest zoom'
		: 'Zoom in on the time line'}
	title={closest ? 'This is the closest zoom' : 'Zoom in (+, or Ctrl with the wheel)'}
	aria-disabled={closest}
	class={closest ? 'opacity-50' : ''}
	data-testid={testid}
	onclick={() => strip?.zoomBy(1.5, at)}><ZoomIn class="size-3.5" /></Button
>
<Button
	variant="ghost"
	size="icon-xs"
	aria-label={whole
		? 'Zoom out on the time line: this is the whole recording'
		: 'Zoom out on the time line'}
	title={whole ? 'This is the whole recording' : 'Zoom out (−)'}
	aria-disabled={whole}
	class={whole ? 'opacity-50' : ''}
	onclick={() => strip?.zoomBy(1 / 1.5, at)}><ZoomOut class="size-3.5" /></Button
>
<Button
	variant="ghost"
	size="icon-xs"
	aria-label="Show the whole time line"
	title={whole ? 'This is the whole recording' : 'The whole recording (0)'}
	aria-disabled={whole}
	class={whole ? 'opacity-50' : ''}
	onclick={() => strip?.showWhole()}><Expand class="size-3.5" /></Button
>
