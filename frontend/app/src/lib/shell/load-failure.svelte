<script lang="ts">
	/**
	 * A read that failed, said in the reader's terms: what could not be loaded, what to do about a failure that may
	 * pass, and the service's own words beneath for whoever has to look into it, with a way to try again unless the
	 * request itself was refused. A refusal is said in the service's words alone. While a try it can wait for runs, the
	 * button says so and takes no other.
	 */
	import { Button } from '@ui-kit/core/button';
	import { Spinner } from '@ui-kit/core/spinner';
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
		/** What Try again does; a promise is the try, over when it settles. */
		onretry: () => unknown;
	} = $props();

	const passing = $derived(mayPass(status));
	let trying = $state(false);
	async function again(): Promise<void> {
		if (trying) return;
		trying = true;
		try {
			await onretry();
		} catch {
			// What failed again is said by whoever shows this.
		} finally {
			trying = false;
		}
	}
</script>

<div class="flex max-w-md flex-col items-center gap-2 p-6 text-center">
	<p class="text-destructive text-sm" role="alert">{what}</p>
	{#if passing}<p class="text-muted-foreground text-xs">{hint}</p>{/if}
	<p class="text-muted-foreground text-xs break-words">
		{passing ? `Details: ${detail}` : detail}
	</p>
	{#if !refusesRequest(status)}
		<!-- Not disabled while it tries, which would take the focus from it. -->
		<Button
			variant="secondary"
			size="sm"
			aria-disabled={trying}
			aria-busy={trying}
			class={trying ? 'opacity-70' : ''}
			onclick={again}
		>
			{#if trying}<Spinner size="sm" label="Trying again" />{/if}Try again</Button
		>
	{/if}
</div>
