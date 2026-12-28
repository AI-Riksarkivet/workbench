<script lang="ts">
	import { match, resolve } from '$app/paths';
	// `/auth/callback` — where the issuer sends the browser back with a code. The code is exchanged
	// here, with the PKCE verifier this browser kept, and the person lands on the page they asked for.
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { Button } from '@ui-kit/core/button';
	import GatePage from '#lib/shell/gate-page.svelte';
	import { completeLogin } from '#lib/auth.svelte.ts';

	let failure = $state<string | null>(null);
	/** Signed in, and on the way to the page asked for, which is shown once what it reads has answered. */
	let signedIn = $state(false);

	onMount(async () => {
		try {
			// The return path rode the OIDC state from `/auth/login?redirect=`; `completeLogin` keeps it
			// only when it is a same-origin path. `goto` rejects a URL that names no route, so a return
			// path that names none lands where the root sends the person (`#lib/landing.ts`) rather than failing a
			// completed sign-in.
			const returnTo = await completeLogin();
			// A sign-in asked without prompting that the issuer could not answer so: the browser is leaving to ask the
			// person, and comes back here.
			if (returnTo === null) return;
			signedIn = true;
			const known = (await match(new URL(returnTo, location.origin))) !== null;
			// oxlint-disable-next-line svelte/no-navigation-without-resolve -- a return path read from the OIDC state, already a same-origin pathname
			await goto(known ? returnTo : resolve('/'), { replace: true, refreshAll: true });
		} catch (err) {
			failure = err instanceof Error ? err.message : String(err);
		}
	});
</script>

<svelte:head><title>Signing in · workbench</title></svelte:head>

{#if failure}
	<GatePage heading="Sign-in did not complete">
		<p class="text-sm" role="alert">
			You are not signed in. A sign-in begun in another tab, or a page opened from its history, can
			end like this.
		</p>
		<p class="text-muted-foreground text-xs break-words">Details: {failure}</p>
		<Button href={resolve('/auth/login')}>Try again</Button>
	</GatePage>
{:else}
	<GatePage heading={signedIn ? 'Opening the workbench' : 'Signing in'} passing />
{/if}
