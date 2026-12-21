<script lang="ts">
	import * as Sidebar from '@ui-kit/core/sidebar';
	import PageNav from './page-nav.svelte';
	import Switcher from './switcher.svelte';
	import type { PageNav as PageNavConfig } from './nav-config.ts';

	// The app's one navigation, on three levels and nothing else: the two halves of the product, the switcher of the
	// object the half is about, and that object's panels or screens. Collapsed, it is their icons.
	let { pathname = '', pageNav = null }: { pathname?: string; pageNav?: PageNavConfig | null } =
		$props();
</script>

<Sidebar.Root collapsible="icon">
	<!-- One landmark over the whole rail, so a screen reader and a test find the app's navigation by name. `contents`
	     keeps its parts as items of the sidebar's own flex column. -->
	<nav aria-label="Pages" class="contents">
		{#if pageNav}
			<Sidebar.Header class="gap-2 pt-2">
				<PageNav
					{pathname}
					items={pageNav.halves.items}
					label={pageNav.halves.label}
					class="grid grid-cols-2 group-data-[collapsible=icon]:grid-cols-1"
				/>
				{#if pageNav.switcher}
					<Switcher switcher={pageNav.switcher} />
				{/if}
			</Sidebar.Header>
			<Sidebar.Content>
				{#if pageNav.rows}
					<Sidebar.Group>
						<Sidebar.GroupLabel>{pageNav.rows.label}</Sidebar.GroupLabel>
						<Sidebar.GroupContent>
							<PageNav {pathname} items={pageNav.rows.items} label={pageNav.rows.label} />
						</Sidebar.GroupContent>
					</Sidebar.Group>
				{/if}
			</Sidebar.Content>
		{/if}
	</nav>
	<Sidebar.Rail />
</Sidebar.Root>
