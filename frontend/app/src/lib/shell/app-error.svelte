<script lang="ts">
	import { Button } from '@ui-kit/core/button';
	import GatePage from './gate-page.svelte';

	// Shared error state for every app's +error.svelte, so a failed route in any
	// page degrades to the SAME branded page (resilient-page principle) instead of a blank
	// document or a per-app one-off. The app's +error.svelte passes page.status/page.error.
	let {
		status = 500,
		heading = 'Something went wrong',
		message = 'Something went wrong.',
		home = '/',
	}: {
		status?: number;
		/** The page's one h1, in words: what happened, not its code. */
		heading?: string;
		message?: string;
		home?: string;
	} = $props();
</script>

<GatePage {heading}>
	<p class="text-muted-foreground text-sm break-words">{message}</p>
	<div class="flex items-center gap-4">
		<Button variant="secondary" href={home}>Back to the datasets</Button>
		<span class="text-muted-foreground font-mono text-xs">HTTP {status}</span>
	</div>
</GatePage>
