<script lang="ts">
	/**
	 * The status bar's word on a project's live updates (`#lib/api/live.svelte.ts`, ADR 0040): connected, connecting,
	 * or lost and being tried again, when what other people change no longer appears by itself and the page reads it
	 * again when the reader comes back to the window, or presses the page's Refresh. Nothing while the reader may not view the
	 * project (`off`): the page says that from its own reads.
	 */
	import type { LiveStatus } from '#lib/api/live.svelte.ts';
	import StatusSegment from './status-segment.svelte';

	let { status }: { status: LiveStatus } = $props();
</script>

{#snippet lost()}
	<p>
		What other people change is no longer shown by itself: it is shown when you come back to this
		window, or when you press Refresh at the top of the page. The connection is tried again on its
		own.
	</p>
{/snippet}

{#if status === 'live'}
	<StatusSegment tone="success">Live updates connected</StatusSegment>
{:else if status === 'connecting'}
	<StatusSegment tone="neutral">Live updates connecting</StatusSegment>
{:else if status === 'lost'}
	<StatusSegment
		tone="warning"
		detail={lost}
		detailLabel="Live updates"
		label="Live updates lost, reconnecting">Live updates lost, reconnecting</StatusSegment
	>
{/if}
