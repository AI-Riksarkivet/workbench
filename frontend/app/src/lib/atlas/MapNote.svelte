<script lang="ts">
	/** What stands over a map: what of what was asked of it could not be read, with the way to ask again, or that nothing
	 *  matches, where only the matches are drawn and the map is blank. */
	import { Button } from '@ui-kit/core/button';
	import { NOTE } from '@workbench/gpu/over-canvas';
	import { isVersionGone } from '#lib/api/version-gone.svelte.ts';
	import { failureText, refusesRequest, statusOf } from '#lib/failure.ts';

	let {
		failure,
		blank,
		legend,
	}: {
		failure: { what: string; error: unknown; again: () => void } | null;
		blank: boolean;
		/** The map's legend shows, which the note stands clear of. */
		legend: boolean;
	} = $props();
</script>

{#if failure || blank}
	<div
		class={['pointer-events-none absolute top-2 left-2 z-10 flex', legend ? 'right-64' : 'right-2']}
	>
		<div class={NOTE} data-over-canvas>
			{#if failure}
				<span class="text-destructive min-w-0" role="alert"
					>{failure.what} {failureText(failure.error)}</span
				>
				{#if !isVersionGone(failure.error) && !refusesRequest(statusOf(failure.error) ?? 0)}
					<Button variant="ghost" size="xs" onclick={failure.again}>Try again</Button>
				{/if}
			{:else}
				<span role="status">Nothing on this map matches</span>
			{/if}
		</div>
	</div>
{/if}
