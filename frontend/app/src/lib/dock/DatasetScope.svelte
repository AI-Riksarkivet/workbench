<script lang="ts">
	/**
	 * Opens the dataset its layout renders (`openDataset`, `./open-dataset.ts`) before the page under it mounts, and
	 * again whenever the layout's load answers anew for it (another `?table=`, a descriptor read again). The layout mounts
	 * one per dataset it shows, so only a result that is rendered ever opens a dataset: a load SvelteKit ran for a
	 * preload or for a navigation the reader overtook returns its data and opens nothing.
	 */
	import { untrack, type Snippet } from 'svelte';
	import { openDataset, type OpenedDataset } from './open-dataset.ts';

	let { opened, children }: { opened: OpenedDataset; children: Snippet } = $props();

	/** The result last opened: the page reads it as it mounts, so it is opened here first, before any child exists. */
	let last = untrack(() => opened);
	openDataset(last);

	$effect.pre(() => {
		const next = opened;
		// The same answer handed on again (a navigation that read nothing new for the layout) opens nothing again: a
		// plain table opened afresh would drop its set-ups.
		if (next.facts === last.facts && next.view === last.view && next.table === last.table) return;
		last = next;
		openDataset(next);
	});
</script>

{@render children()}
