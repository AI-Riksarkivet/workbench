<script lang="ts">
	/**
	 * A read that failed, said in the reader's terms: what could not be loaded, what to do about a failure that may
	 * pass, and the service's own words beneath for whoever has to look into it, with a way to try again unless the
	 * request itself was refused. A refusal is said in the service's words alone.
	 */
	import { Button } from '@ui-kit/core/button';
	import { mayPass, refusesRequest } from '#lib/failure.ts';

	let {
		what,
		detail,
		status,
		hint = 'Try again. If it keeps failing, the dataset may be unavailable right now.',
		onretry,
	}: {
		/** What could not be loaded, as a sentence: "The embedding map could not be loaded." */
		what: string;
		/** The service's own description of the failure. */
		detail: string;
		/** What the read was answered with; 0 where no answer came, or none is known. */
		status: number;
		/** What to do about a failure that may pass, in the reader's terms. */
		hint?: string;
		onretry: () => void;
	} = $props();

	const passing = $derived(mayPass(status));
</script>

<div class="flex max-w-md flex-col items-center gap-2 p-6 text-center">
	<p class="text-destructive text-sm" role="alert">{what}</p>
	{#if passing}<p class="text-muted-foreground text-xs">{hint}</p>{/if}
	<p class="text-muted-foreground text-xs break-words">
		{passing ? `Details: ${detail}` : detail}
	</p>
	{#if !refusesRequest(status)}
		<Button variant="secondary" size="sm" onclick={onretry}>Try again</Button>
	{/if}
</div>
