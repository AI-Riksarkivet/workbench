<script lang="ts">
	/**
	 * How long a load took, where it was slow (`slowTime`): quiet, and pressed it opens the page's Load times. In the
	 * footer of the panel it was for, or in the Player's header, which has no footer.
	 */
	import { dockControl } from './dock-control.svelte.ts';
	import { slowTime } from './panel-footer.ts';

	let { ms }: { ms: number | null } = $props();
	const slow = $derived(slowTime(ms));
</script>

{#if slow !== null}
	<!-- Of the page this panel is of, also from a window of its own. -->
	<button
		type="button"
		class="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 shrink-0 rounded-sm text-xs tabular-nums underline-offset-2 outline-none hover:underline focus-visible:ring-2"
		title="How long this took to load. Press to see every load of this page."
		onclick={() => dockControl.focus('reads')}>Took {slow}</button
	>
{/if}
