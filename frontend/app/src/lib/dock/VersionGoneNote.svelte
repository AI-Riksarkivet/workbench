<script lang="ts">
	/**
	 * What a panel, or the whole page, says in its place when its read met a version that is gone (`isVersionGone`,
	 * `#lib/api/version-gone.svelte.ts`): one sentence and the page's one Refresh (`./page-refresh.svelte.ts`), never a
	 * Try again, which would read the same version again.
	 */
	import { Button } from '@ui-kit/core/button';
	import type { GoneVersion } from '#lib/api/version-gone.svelte.ts';
	import { pageRefresh } from './page-refresh.svelte.ts';
	import { goneText } from './status.ts';

	/** The table and version gone, said by name where the page has no panel to stand in (its bar names them for one). */
	let {
		gone = null,
		onlatest = null,
	}: {
		gone?: GoneVersion | null;
		/** Opens the dataset at the latest, for a page whose address names what is gone and that has no Refresh. */
		onlatest?: (() => void) | null;
	} = $props();
</script>

<div class="mx-auto flex max-w-md flex-col items-center gap-2 p-6 text-center" data-version-gone>
	<p class="text-sm font-medium" role="alert">
		{gone === null ? 'This version is gone' : goneText(gone)}.{onlatest === null
			? ' Refresh reads the latest.'
			: ''}
	</p>
	{#if onlatest !== null}
		<Button variant="secondary" size="sm" onclick={onlatest}>Open the latest</Button>
	{:else if pageRefresh.offered}
		<Button
			variant="secondary"
			size="sm"
			disabled={pageRefresh.refreshing}
			onclick={() => pageRefresh.run()}>{pageRefresh.refreshing ? 'Refreshing…' : 'Refresh'}</Button
		>
	{/if}
</div>
