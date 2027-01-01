<script lang="ts">
	/** Where a person lands, after signing in too. A deep link names its page and never passes here. */
	import { page } from '$app/state';
	import Home from '#lib/home/Home.svelte';
	import { titleOf } from '#lib/nav.ts';
	import { HOME } from '#lib/nav-names.ts';
	import { linkWith, projectOf } from '#lib/project.ts';
	import { readRecents } from '#lib/shell/recents.ts';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	const recents = $derived(
		data.railKey === null
			? { datasets: [], projects: [] }
			: {
					datasets: readRecents(data.railKey, 'datasets'),
					projects: readRecents(data.railKey, 'projects'),
				},
	);
</script>

<svelte:head><title>{titleOf(HOME)}</title></svelte:head>

<Home link={linkWith(projectOf(page.url))} {recents} />
