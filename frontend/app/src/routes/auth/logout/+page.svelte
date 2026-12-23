<script lang="ts">
	// `/auth/logout` — the shell's sign-out link: forget any canvas edits kept across a sign-in, drop the in-memory
	// session, end the issuer's.
	import { onMount } from 'svelte';
	import { logout } from '#lib/auth.svelte.ts';
	import GatePage from '#lib/shell/gate-page.svelte';
	import { forgetPendingEdits } from '#lib/canvas/pending.ts';

	onMount(() => {
		forgetPendingEdits();
		void logout();
	});
</script>

<svelte:head><title>Signing out · workbench</title></svelte:head>

<GatePage heading="Signing out" passing />
