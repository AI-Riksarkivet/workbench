<script lang="ts">
	import * as Sidebar from '@ui-kit/core/sidebar';
	import PageNav from './page-nav.svelte';
	import Switcher from './switcher.svelte';
	import type { PageNav as PageNavConfig } from './nav-config.ts';

	// The app's one navigation, on three levels and nothing else: the menu's places, the switcher of the object the open
	// one is about, and that object's panels or screens. Collapsed, it is their icons.
	let { pathname = '', pageNav = null }: { pathname?: string; pageNav?: PageNavConfig | null } =
		$props();

	/** The rows that are places to go: a panel that opens with what it shows is found by "Go to…" alone. */
	const groups = $derived(
		(pageNav?.rows?.groups ?? [])
			.map(({ label, items }) => ({ label, items: items.filter((row) => row.listed !== false) }))
			.filter(({ items }) => items.length > 0),
	);
</script>

<Sidebar.Root collapsible="icon">
	<!-- One landmark over the whole rail, so a screen reader and a test find the app's navigation by name. `contents`
	     keeps its parts as items of the sidebar's own flex column. -->
	<nav aria-label="Pages" class="contents">
		{#if pageNav}
			<Sidebar.Header class="gap-2 pt-2">
				<PageNav {pathname} items={pageNav.places} label="Places" />
				{#if pageNav.switcher}
					<Switcher switcher={pageNav.switcher} />
				{/if}
			</Sidebar.Header>
			<Sidebar.Content>
				{#each groups as { label, items } (label)}
					<Sidebar.Group>
						<Sidebar.GroupLabel>{label}</Sidebar.GroupLabel>
						<Sidebar.GroupContent>
							<PageNav {pathname} {items} {label} />
						</Sidebar.GroupContent>
					</Sidebar.Group>
				{/each}
			</Sidebar.Content>
		{/if}
	</nav>
	<Sidebar.Rail />
</Sidebar.Root>
