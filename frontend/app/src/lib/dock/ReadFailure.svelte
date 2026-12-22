<script lang="ts">
	/**
	 * A panel's failed read, said in its place: a version cleanup removed as `./VersionGoneNote.svelte` says it (with the
	 * page's one Refresh), any other failure as `LoadFailure` says one of its status.
	 */
	import LoadFailure from '#lib/shell/load-failure.svelte';
	import { isVersionGone } from '#lib/api/version-gone.svelte.ts';
	import { failureText, statusOf } from '#lib/failure.ts';
	import VersionGoneNote from './VersionGoneNote.svelte';

	let {
		what,
		error,
		onretry,
	}: {
		/** What could not be loaded, as a sentence. */
		what: string;
		/** What the read threw. */
		error: unknown;
		onretry: () => void;
	} = $props();
</script>

{#if isVersionGone(error)}
	<VersionGoneNote />
{:else}
	<LoadFailure {what} detail={failureText(error)} status={statusOf(error) ?? 0} {onretry} />
{/if}
