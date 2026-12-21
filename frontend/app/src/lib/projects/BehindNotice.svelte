<script lang="ts">
	/**
	 * Says that a read made behind the page's back (a live change, the reader's return to the window) did not reach an
	 * answer (`behind`, the failure's own words): the page still shows what it last read. Whether live updates are
	 * connected is the status bar's to say (`ProjectStatus.svelte`). Nothing is shown otherwise.
	 */
	import { WifiOff } from '@lucide/svelte';

	let { behind }: { behind: string | null } = $props();
</script>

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
