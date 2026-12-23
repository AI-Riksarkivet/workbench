<script lang="ts">
	import { mergeProps } from 'bits-ui';
	import * as Sidebar from '@ui-kit/core/sidebar';
	import { useSidebar } from '@ui-kit/core/sidebar';
	import { currentOf, REST_MS, type PageNavLeaf } from './nav-config.ts';

	// One list of the sidebar's rows: the halves of the product, or the open object's panels or screens. Each row is
	// its icon and its name, and its tooltip what it is for, or why it cannot be opened; collapsed to icons, the tooltip
	// leads with the name, which stays the row's accessible name. `hints` off leaves the tooltip to the icons and to the
	// rows that cannot be opened.
	let {
		pathname = '',
		items,
		label,
		hints = true,
		class: className = '',
	}: {
		pathname?: string;
		items: PageNavLeaf[];
		label: string;
		hints?: boolean;
		class?: string;
	} = $props();

	const sidebar = useSidebar();
	const icons = $derived(sidebar.state === 'collapsed');

	const uid = $props.id();
	const noteId = (leaf: PageNavLeaf) => `${uid}-refusal-${leaf.key ?? leaf.title}`;

	/** The row whose tooltip is held back, and where the pointer pressed it: the one just picked, until the pointer
	 *  MOVES away from that point. The rail stays mounted across the navigation a pick causes, and the page transition
	 *  that navigation runs covers the rail for a moment: the row sees the pointer leave and come back without it
	 *  moving, and its tooltip (a hover's, opened on a delay) would open over the new page under a pointer resting where
	 *  it clicked. Neither a leave nor the focus (which the navigation moves too) says the person moved on; the pointer
	 *  moving does. */
	let quiet = $state<{ key: string; x: number; y: number } | null>(null);
	/** How far the pointer moves before a picked row's tooltip may open again, in CSS pixels. */
	const MOVED = 4;

	const keyOf = (leaf: PageNavLeaf): string => leaf.key ?? leaf.title;

	/** Rows several of which are open at once (a dataset's panels): an open one has its icon in the accent and its name in
	 *  the full ink, the rest are muted, with no tint to add to the page. */
	const OPEN = '[&>svg:first-child]:text-primary hover:[&>svg:first-child]:text-primary';
	const quietly = (leaf: PageNavLeaf): string =>
		leaf.mark !== 'quiet' ? '' : leaf.match(pathname) ? OPEN : 'text-muted-foreground';

	function held(leaf: PageNavLeaf, e: PointerEvent): void {
		quiet = { key: keyOf(leaf), x: e.clientX, y: e.clientY };
	}
	function moved(e: PointerEvent): void {
		if (quiet && Math.hypot(e.clientX - quiet.x, e.clientY - quiet.y) > MOVED) quiet = null;
	}

	/** A row that acts on its page runs its act on a plain click; a click asking for another tab or window (a
	 *  modifier, the middle button) is left to the link. */
	function acted(leaf: PageNavLeaf, e: MouseEvent): void {
		if (sidebar.isMobile) sidebar.setOpenMobile(false);
		if (!leaf.onselect || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
			return;
		e.preventDefault();
		leaf.onselect();
	}
</script>

<svelte:window onpointermove={moved} />

<Sidebar.Menu aria-label={label} class={className}>
	{#each items as leaf (keyOf(leaf))}
		{@const said = leaf.unavailable ? `Not available: ${leaf.unavailable}` : leaf.about}
		{#snippet tooltip()}
			<span class="grid gap-0.5">
				{#if icons}<span>{leaf.title}</span>{/if}
				{#if said}<span class={[icons && 'opacity-75']}>{said}</span>{/if}
			</span>
		{/snippet}
		<Sidebar.MenuItem>
			<Sidebar.MenuButton
				tooltipContent={tooltip}
				tooltipContentProps={{
					hidden: !icons && !(said && (hints || leaf.unavailable)),
					class: quiet?.key === keyOf(leaf) ? 'hidden' : '',
				}}
				tooltipProps={{
					// It lies over the page beside the sidebar, whose controls a press on it is for.
					disableHoverableContent: true,
					...(icons ? {} : { delayDuration: REST_MS }),
				}}
				isActive={leaf.mark !== 'quiet' && leaf.match(pathname)}
				class={quietly(leaf)}
			>
				{#snippet child({ props })}
					{#if leaf.unavailable}
						<!-- SHOWN, not hidden, and not a link: an anchor with an href is reachable by paste however it is
						     styled, and this must not navigate to a page that cannot render. A button that does nothing,
						     so Tab still reaches it, its reason its description and its tooltip. It takes the pointer,
						     which the menu button's own style refuses a disabled row, so a hover shows that tooltip. -->
						<button
							type="button"
							{...props}
							aria-disabled="true"
							aria-describedby={noteId(leaf)}
							class="{(props['class'] as string) ??
								''} w-full cursor-not-allowed opacity-50 aria-disabled:pointer-events-auto!"
						>
							<leaf.icon />
							<span>{leaf.title}</span>
						</button>
					{:else}
						<a
							href={leaf.href}
							{...mergeProps(props, {
								// Held back from the press on, while the tooltip is still open: once it starts to close it
								// takes no props.
								onpointerdown: (e: PointerEvent) => held(leaf, e),
								onclick: (e: MouseEvent) => acted(leaf, e),
							})}
							aria-current={currentOf(leaf, pathname)}
						>
							<leaf.icon />
							<span>{leaf.title}</span>
						</a>
					{/if}
				{/snippet}
			</Sidebar.MenuButton>
			{#if leaf.unavailable}<span id={noteId(leaf)} hidden>{leaf.unavailable}</span>{/if}
		</Sidebar.MenuItem>
	{/each}
</Sidebar.Menu>
