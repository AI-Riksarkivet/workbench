<script lang="ts">
	/** The projects of every organisation the reader belongs to, and the designer that creates one. */
	import { who } from '#lib/shell/who.svelte.ts';
	import { invalidateAll } from '$app/navigation';
	import ProjectsLanding from '#lib/projects/ProjectsLanding.svelte';
	import LoadFailure from '#lib/shell/load-failure.svelte';
	import { ANNOTATOR_HINT } from '#lib/projects/presentation.ts';
	import { titleOf } from '#lib/nav.ts';

	const orgs = $derived(who.me?.orgs.map((o) => o.org) ?? []);
</script>

<svelte:head><title>{titleOf('Projects')}</title></svelte:head>

{#if who.awaited}
	<h1 class="sr-only">Projects</h1>
	<p class="text-muted-foreground p-6 text-sm" role="status">
		Waiting for the annotator, which has not answered yet…
	</p>
{:else if who.failure !== null}
	<h1 class="sr-only">Projects</h1>
	<LoadFailure
		what="Which organisations you belong to could not be read."
		detail={who.failure.detail}
		status={who.failure.status}
		hint={ANNOTATOR_HINT}
		onretry={() => void invalidateAll()}
	/>
{:else}
	<ProjectsLanding {orgs} />
{/if}
