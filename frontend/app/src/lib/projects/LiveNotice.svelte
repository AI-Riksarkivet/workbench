<script lang="ts">
	/**
	 * Says what stands between a page that shows a project's work and that work as it is now. While the project's live
	 * feed is lost (`#lib/api/live.svelte.ts`), what other people do no longer appears by itself, and the page reads again
	 * when the reader comes back to the window. And when a read made behind the page's back did not reach an answer
	 * (`behind`, the failure's own words), the page still shows what it last read. Nothing is shown otherwise.
	 */
	import { WifiOff } from '@lucide/svelte';
	import type { LiveStatus } from '#lib/api/live.svelte.ts';

	let { status, behind = null }: { status: LiveStatus; behind?: string | null } = $props();
</script>

{#if status === 'lost'}
	<p
		class="bg-muted/40 text-muted-foreground flex items-center gap-2 rounded-md border px-3 py-1.5 text-xs"
		role="status"
		data-testid="live-lost"
	>
		<WifiOff class="size-3.5 shrink-0" aria-hidden="true" />
		Live updates have stopped: what other people change is shown when you come back to this window, or
		press Refresh. Reconnecting…
	</p>
{/if}
{#if behind !== null}
	<p
		class="bg-muted/40 text-muted-foreground flex items-center gap-2 rounded-md border px-3 py-1.5 text-xs"
		role="status"
		data-testid="live-behind"
	>
		<WifiOff class="size-3.5 shrink-0" aria-hidden="true" />
		This page could not be read again just now ({behind}): it shows what it last read, and nothing
		of yours is lost.
	</p>
{/if}
