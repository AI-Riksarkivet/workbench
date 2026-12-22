<script lang="ts">
	import type { Snippet } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import * as Sidebar from '@ui-kit/core/sidebar';
	import { Separator } from '@ui-kit/core/separator';
	import { BlockMark } from '@ui-kit/core/block-mark';
	import AppSidebar from './app-sidebar.svelte';
	import NavbarUser from './navbar-user.svelte';
	import ActivityCenter from './activity-center.svelte';
	import { Button } from '@ui-kit/core/button';
	import { Kbd } from '@ui-kit/core/kbd';
	import * as DropdownMenu from '@ui-kit/core/dropdown-menu';
	import { Search } from '@lucide/svelte';
	import * as Breadcrumb from '@ui-kit/core/breadcrumb';
	import MenuLink from './menu-link.svelte';
	import { gsap } from 'gsap';
	import type { ActivityFeed, NavUser, PageNav } from './nav-config.ts';
	import { pathCrumbs, type Crumb } from './breadcrumb.ts';
	import { headerPart } from './header-part.svelte.ts';
	import { statusBar } from './status-bar.svelte.ts';
	import { rememberOpen, rememberedOpen, type RailKind } from './sidebar-memory.ts';
	import { crumbNames } from './crumb-names.svelte.ts';
	import { PALETTE_KEYS } from './palette.ts';
	import { EVERYWHERE, ariaKeys } from './shortcuts.svelte.ts';

	// Subtle content settle-in. Runs once when the shell MOUNTS — i.e. on a fresh
	// document load, which is every full-page landing — so the page gently
	// rises + fades in instead of snapping after the hard nav. Only the content area
	// animates; the sidebar/shell stay put. In-app soft navs don't remount the shell, so
	// this does NOT replay on every click (kept subtle, not annoying); those keep each
	// app's onNavigate view transition. browser-only: the wrapper starts at opacity:0 (CSS
	// below) so the first paint never shows content pre-animation (no flash); GSAP fades
	// it in and clears the transform so nothing lingers (no containing block for fixed/
	// portaled children). Reduced-motion: no animation, just reveal.
	function contentEnter(el: HTMLElement) {
		if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
			el.style.opacity = '1';
			return;
		}
		const tween = gsap.fromTo(
			el,
			{ y: 8 },
			{ opacity: 1, y: 0, duration: 0.32, ease: 'power2.out', clearProps: 'transform' },
		);
		return () => tween.kill();
	}

	// The application shell: the app's one navigation, a sidebar of every page's routes,
	// beside a content inset headed by one slim row — the rail's toggle, the breadcrumb, the bell and
	// the account menu. `pathname` and `routeId` come from the app's `$app/state` and drive the
	// breadcrumb and the rail's active row.
	let {
		pathname = '',
		routeId = null,
		// No fabricated default: a page that passes no `user` renders the signed-out states, never an
		// account named after the product.
		user = null,
		authEnabled = false,
		railKey = null,
		rail = 'page',
		pageNav = null,
		activity = null,
		pages = null,
		groups = null,
		link = (path: string) => path,
		onpalette = null,
		children,
	}: {
		pathname?: string;
		/** The route `pathname` matched (`$app/state`'s `page.route.id`): the breadcrumb prints the
		 *  segments it declares as parameters (catalog names) exactly as written. */
		routeId?: string | null;
		/** `null` = no resolved identity: signed out on an auth-on stack, or auth off entirely. */
		user?: NavUser | null;
		authEnabled?: boolean;
		/** The key the person's rail choices are kept under (`sidebar-memory.ts`'s `railKey`, made by the app's first
		 *  load), or null where nothing is remembered. */
		railKey?: string | null;
		/** The kind of page this is to the rail: how it starts, until the reader opens or collapses it by hand. */
		rail?: RailKind;
		/** The sidebar's routes; null renders an empty rail. */
		pageNav?: PageNav | null;
		/** The reader's activity for the bell (see `ActivityFeed`). The shell never stores it; `null`
		 *  renders no bell at all. */
		activity?: ActivityFeed | null;
		/** Every path that is a page of its own, with the name the sidebar gives it. A crumb on one of
		 *  them reads that name and links there; a crumb on a path that is no page (`/catalog`, a group)
		 *  is plain text. Null: every crumb is a link with its route word. */
		pages?: ReadonlyMap<string, string> | null;
		/** The paths that name a group of pages (`/catalog`), with the sidebar group's name: their
		 *  crumb is plain text in that name. */
		groups?: ReadonlyMap<string, string> | null;
		/** The href a crumb's path links to: the app resolves it and carries the reader's `?project=`. */
		link?: (path: string) => string;
		/** Opens the command palette (`command-palette.svelte`), from the header's own button; null renders none. */
		onpalette?: (() => void) | null;
		children: Snippet;
	} = $props();

	// The breadcrumb is the route's own trail: every path segment is a crumb, a project's page reads
	// Projects then the project.
	// The root path has no segment, so its one crumb is its page's name when the app names it.
	const rootCrumb = $derived(
		pathname === '/' && pages?.has('/') ? [{ id: '', label: pages.get('/') ?? '', href: '/' }] : [],
	);
	const crumbs = $derived(
		[...rootCrumb, ...pathCrumbs(pathname, routeId)].map((crumb): ShellCrumb => {
			// A segment a page named (a project's title, an item's name) reads as that name, its id the tooltip, and is a
			// page of its own: a page names only its own route's paths (`nameCrumb`), so a named crumb links back to it.
			const named = crumbNames.get(crumb.href);
			const base = named ? { ...crumb, label: named.label, title: named.title } : crumb;
			return pages === null
				? { ...base, page: true }
				: {
						...base,
						label: named?.label ?? pages.get(crumb.href) ?? groups?.get(crumb.href) ?? crumb.label,
						page: pages.has(crumb.href) || named !== undefined,
					};
		}),
	);
	// A deep path does not fit one row, so the MIDDLE of the trail folds behind an ellipsis menu
	// rather than squeezing every crumb into illegibility — and the current page, the one crumb worth
	// keeping, is never the thing that disappears.
	const trail = $derived(Breadcrumb.foldTrail(crumbs, 4));
	// Every crumb but the last is a link back up its own path; the last IS the current page, so it
	// renders as text and carries aria-current instead.
	const lastCrumbId = $derived(trail.tail.at(-1)?.id);
	// A separator goes BETWEEN crumbs, so the first one has none.
	const firstCrumbId = $derived(crumbs[0]?.id);

	/** A crumb, and whether its path is a page a link can open. */
	type ShellCrumb = Crumb & { page: boolean; title?: string };

	// Bound, so the trigger and cmd/ctrl+b open and close the rail. Until the reader opens or collapses it by hand, it
	// follows the page and the window: an icon alone does not say what a dataset's panel is, so its rows are named
	// wherever the window has the room for them beside the dock. Their choice is remembered in this browser per kind of
	// page (`sidebar-memory.ts`), read as the shell first renders so the rail is drawn as they left it from the first
	// paint, and holds on every page of that kind; on a phone the sidebar is the off-canvas sheet, which this does not
	// touch.
	const remembered = (key: string | null): Record<RailKind, boolean | null> => ({
		dock: key === null ? null : rememberedOpen(key, 'dock'),
		canvas: key === null ? null : rememberedOpen(key, 'canvas'),
		page: key === null ? null : rememberedOpen(key, 'page'),
	});
	// Read again for another person's key, and set by hand in between.
	let chosen = $derived(remembered(railKey));
	/** A window with room for the rows' names beside a dataset's panels: 1440 pixels and more. */
	const roomy = new MediaQuery('min-width: 90rem');
	const starts = $derived<Record<RailKind, boolean>>({
		dock: roomy.current,
		canvas: false,
		page: true,
	});
	const sidebarOpen = $derived(chosen[rail] ?? starts[rail]);
	/** The reader opened or collapsed the rail by hand: their choice holds on this kind of page, and after a reload. */
	function remember(open: boolean): void {
		chosen = { ...chosen, [rail]: open };
		if (railKey !== null) rememberOpen(railKey, rail, open);
	}
</script>

{#snippet ancestor(crumb: ShellCrumb)}
	{#if crumb.page === false}
		<!-- A path that is no page of its own (a group such as Catalog): naming it places the reader,
		     linking it would send them somewhere else. -->
		<Breadcrumb.Text title={crumb.title}>{crumb.label}</Breadcrumb.Text>
	{:else}
		<!-- The ring inside the link: the header's row clips what overflows it. -->
		<Breadcrumb.Link
			href={link(crumb.href)}
			title={crumb.title}
			class="px-0.5 focus-visible:ring-inset">{crumb.label}</Breadcrumb.Link
		>
	{/if}
{/snippet}

<!-- The first stop on every page: past the sidebar's rows straight to the page's own content. -->
<a
	href="#main-content"
	class="bg-primary text-primary-foreground focus-visible:ring-ring sr-only z-50 px-3 py-2 text-sm focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus-visible:ring-2"
	onclick={(e) => {
		e.preventDefault();
		document.getElementById('main-content')?.focus();
	}}>Skip to content</a
>
<Sidebar.Provider
	bind:open={() => sidebarOpen, (open) => (chosen = { ...chosen, [rail]: open })}
	onOpenChange={remember}
	class="h-svh overflow-hidden"
>
	<!-- The one navigation, on every page. -->
	<AppSidebar {pathname} {pageNav} />
	<Sidebar.Inset class="flex min-w-0 flex-col overflow-hidden">
		<!-- STATIC on purpose: a positioned header becomes the containing block of whatever chrome it
		     opens. A page whose content paints over chrome lowers itself (the workbench's dock isolates
		     its own stacking context); the shared shell is never raised. -->
		<header
			class="border-border flex h-13 min-w-0 shrink-0 items-center gap-3 border-b px-4 md:px-6"
		>
			<Sidebar.Trigger class="text-muted-foreground hover:text-foreground -ml-1.5 shrink-0" />
			<!-- The app's mark: the accent's ramp as a row of blocks, beside the product's name. -->
			<span class="flex shrink-0 items-end gap-2" data-slot="app-mark">
				<BlockMark />
				<span class="text-foreground hidden text-[0.75rem] leading-none uppercase sm:inline"
					>workbench</span
				>
			</span>
			<Separator orientation="vertical" class="data-[orientation=vertical]:h-4" />
			<!-- The path and what the page puts beside its name take the row's free width; a trail too long to fit folds
			     its MIDDLE behind the ellipsis menu (`foldTrail`) instead of shrinking the current page. -->
			<div class="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
				<Breadcrumb.Root class="min-w-0 overflow-hidden">
					<Breadcrumb.List class="flex-nowrap">
						{#each trail.lead as crumb (crumb.id)}
							<Breadcrumb.Item class="shrink-0">{@render ancestor(crumb)}</Breadcrumb.Item>
						{/each}
						{#if trail.hidden.length > 0}
							<!-- The folded middle: an affordance, not a deletion — every skipped ancestor is one
							     click away, so the trail stays navigable at any width. -->
							<Breadcrumb.Separator />
							<Breadcrumb.Item class="shrink-0">
								<DropdownMenu.Root>
									<DropdownMenu.Trigger>
										{#snippet child({ props })}
											<Breadcrumb.Ellipsis
												{...props}
												label="Show hidden breadcrumbs"
												class="focus-visible:ring-inset"
											/>
										{/snippet}
									</DropdownMenu.Trigger>
									<DropdownMenu.Content class="min-w-40" side="bottom" align="start">
										{#each trail.hidden as crumb (crumb.id)}
											{#if crumb.page === false}
												<DropdownMenu.Item disabled>{crumb.label}</DropdownMenu.Item>
											{:else}
												<!-- The anchor IS the menu item, so one element takes focus and the Enter. -->
												<MenuLink href={link(crumb.href)} class="truncate">{crumb.label}</MenuLink>
											{/if}
										{/each}
									</DropdownMenu.Content>
								</DropdownMenu.Root>
							</Breadcrumb.Item>
						{/if}
						{#each trail.tail as crumb (crumb.id)}
							{#if crumb.id !== firstCrumbId}<Breadcrumb.Separator />{/if}
							<Breadcrumb.Item>
								{#if crumb.id === lastCrumbId}
									<Breadcrumb.Page class="font-medium" title={crumb.title}
										>{crumb.label}</Breadcrumb.Page
									>
								{:else}
									<!-- An ancestor: `foldTrail` puts the whole trail in `tail` when it fits. -->
									{@render ancestor(crumb)}
								{/if}
							</Breadcrumb.Item>
						{/each}
					</Breadcrumb.List>
				</Breadcrumb.Root>
				{#if headerPart.segments}
					<!-- What the page puts beside its name (a dataset's view picker): after the path in reading and Tab order,
					     outside its landmark, since it is no level of the path. -->
					<span aria-hidden="true" class="text-muted-foreground/40 shrink-0">/</span>
					<div class="flex min-w-0 items-center" data-slot="header-part">
						{#key headerPart.owner}
							{@render headerPart.segments(headerPart.value)}
						{/key}
					</div>
				{/if}
			</div>
			<div class="ml-auto flex shrink-0 items-center gap-1">
				{#if onpalette}
					<Button
						variant="ghost"
						size="sm"
						aria-keyshortcuts={ariaKeys(EVERYWHERE.palette)}
						onclick={onpalette}
					>
						<Search class="size-3.5" /> Go to…
						<Kbd>{PALETTE_KEYS}</Kbd>
					</Button>
				{/if}
				{#if activity}
					<ActivityCenter
						entries={activity.entries}
						unread={activity.unread}
						onopen={activity.onopen}
						onclear={activity.onclear}
					/>
				{/if}
				<NavbarUser {user} {authEnabled} {pathname} {link} />
			</div>
		</header>
		<div
			id="main-content"
			tabindex="-1"
			class="content-enter flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden outline-none"
			{@attach contentEnter}
		>
			{@render children()}
		</div>
		{#if statusBar.segments}
			<!-- The status bar: one line at the foot of the page, on a page that says where it stands, and none on one that
			     does not. A region named Status (a `<footer>` inside the inset's `<main>` is no landmark), polite, so a
			     change of what it says (a newer version, live updates lost) is read out without taking the focus. The line
			     is mounted afresh, a new region, for each component that hands one over (its owner, `shown.svelte.ts`), so a
			     page that mounts its own reads nothing out as it appears; what one owner says next is read out. -->
			{#key statusBar.owner}
				<section
					aria-label="Status"
					aria-live="polite"
					class="border-border text-muted-foreground flex h-7 min-w-0 shrink-0 items-center overflow-hidden border-t text-xs md:px-3 [&>*+*]:border-l"
				>
					{@render statusBar.segments(statusBar.value)}
				</section>
			{/key}
		{/if}
	</Sidebar.Inset>
</Sidebar.Provider>

<style>
	/* Start hidden so a fresh-document first paint never shows content before the GSAP
	   contentEnter fades it in (no flash). The app renders in the browser only, so an
	   initial opacity:0 is safe; GSAP sets inline opacity:1 once it runs, which
	   overrides this. Reduced-motion users get it visible immediately. */
	.content-enter {
		opacity: 0;
	}
	@media (prefers-reduced-motion: reduce) {
		.content-enter {
			opacity: 1;
		}
	}
</style>
