<script lang="ts">
	import { Check, ChevronRight, ListTree, MoreHorizontal } from '@lucide/svelte';
	import { goto } from '$app/navigation';
	import * as Collapsible from '@riksarkivet/ui/collapsible';
	import * as DropdownMenu from '@riksarkivet/ui/dropdown-menu';
	import * as Sidebar from '@riksarkivet/ui/sidebar';
	import { useSidebar } from '@riksarkivet/ui/sidebar';
	import { mergeProps } from 'bits-ui';
	import type { PageNav, PageNavAction, PageNavGroup, PageNavLeaf } from './nav-config.ts';

	// The app's routes, in sections, all soft navigations inside one router.
	let { pathname = '', nav = null }: { pathname?: string; nav?: PageNav | null } = $props();

	// The RAIL's own collapse state. Load-bearing for `groupOpen` below: in icon mode a collapsed
	// group renders NOTHING — `Collapsible.Content` does not mount its items — so the icons vanish,
	// and the label you would click to get them back is itself hidden by `group-data-[collapsible=icon]`.
	// The rail would then show a gap where a section is, with no way to recover it.
	const sidebar = useSidebar();

	/** The groups the reader collapsed or opened by hand, by label: their choice holds until they
	 *  change it, including while they navigate. */
	let chosen = $state<Record<string, boolean>>({});

	/** A group is open as the reader left it; until they choose, when it is not declared collapsed or
	 *  holds the active route. Always open while the rail is collapsed to icons, where "closed" would
	 *  mean the section's icons are simply absent. */
	function groupOpen(group: PageNavGroup, p: string): boolean {
		if (sidebar.state === 'collapsed') return true;
		const choice = group.label === undefined ? undefined : chosen[group.label];
		return choice ?? (!group.defaultCollapsed || holdsActive(group.items, p));
	}

	function holdsActive(items: PageNavLeaf[], p: string): boolean {
		return items.some((i) => isActive(i, p));
	}

	/** Each distinct reason a group's rows cannot be opened, said once under the group. */
	function refusals(items: PageNavLeaf[]): string[] {
		return [...new Set(items.flatMap((i) => (i.unavailable ? [i.unavailable] : [])))];
	}

	const uid = $props.id();
	const noteId = (group: number, reason: number) => `${uid}-refusal-${group}-${reason}`;

	/** The row whose tooltip is held back, and where the pointer pressed it: the one just picked, until the pointer
	 *  MOVES away from that point. The rail stays mounted across the navigation a pick causes, and the page transition
	 *  that navigation runs covers the rail for a moment: the row sees the pointer leave and come back without it
	 *  moving, and its tooltip (a hover's, opened on a delay) would open over the new page under a pointer resting where
	 *  it clicked. Neither a leave nor the focus (which the navigation moves too) says the person moved on; the pointer
	 *  moving does. */
	let quiet = $state<{ title: string; x: number; y: number } | null>(null);
	/** How far the pointer moves before a picked row's tooltip may open again, in CSS pixels. */
	const MOVED = 4;

	function held(leaf: PageNavLeaf, e: PointerEvent): void {
		quiet = { title: leaf.title, x: e.clientX, y: e.clientY };
	}
	/** The mobile sheet closes once the reader picks a page in it. */
	function picked(): void {
		if (sidebar.isMobile) sidebar.setOpenMobile(false);
	}
	function moved(e: PointerEvent): void {
		if (quiet && Math.hypot(e.clientX - quiet.x, e.clientY - quiet.y) > MOVED) quiet = null;
	}

	/** Active if the leaf matches, or any of its children do (so a parent highlights and expands
	 *  while you are inside it). */
	function isActive(leaf: PageNavLeaf, p: string): boolean {
		return leaf.match(p) || (leaf.children?.some((c) => c.match(p)) ?? false);
	}

	const keyOf = (leaf: PageNavLeaf): string => leaf.key ?? leaf.title;

	/** What `aria-current` says on the row: only an active one says anything. */
	const currentOf = (active: boolean, leaf: PageNavLeaf): 'page' | 'true' | undefined =>
		active ? (leaf.current ?? 'page') : undefined;

	/** A row that acts on its page runs its act on a plain click; a click asking for another tab or window (a
	 *  modifier, the middle button) is left to the link. */
	function acted(leaf: PageNavLeaf, e: MouseEvent): void {
		picked();
		if (!leaf.onselect || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
			return;
		e.preventDefault();
		leaf.onselect();
	}

	/** A sub-route chosen from the icon rail's menu: its act, or its page. */
	function chose(leaf: PageNavLeaf): void {
		if (leaf.onselect) leaf.onselect();
		else if (leaf.href !== undefined) void goto(leaf.href);
	}

	/** Whether `leaf` opens a run of rows under a new heading (`section`) in `items`. */
	function startsSection(items: PageNavLeaf[], index: number): boolean {
		const section = items[index]?.section;
		return section !== undefined && items[index - 1]?.section !== section;
	}
</script>

{#snippet leafLink(
	leaf: PageNavLeaf,
	props: Record<string, unknown>,
	describedBy: string | undefined,
	active: boolean,
)}
	{#if leaf.unavailable}
		<!-- SHOWN, not hidden — and not a link. A <span> rather than a disabled <a>: an anchor with an
		     href is reachable by keyboard and by paste however it is styled, and this must not navigate
		     to a page that cannot render. `aria-disabled`, and the reason as its description: the
		     group's note below the rows, which a pointer, a keyboard and a touch all reach. -->
		<span
			{...props}
			aria-disabled="true"
			aria-describedby={describedBy}
			class="cursor-not-allowed opacity-50 {(props['class'] as string) ?? ''}"
		>
			{@render label(leaf)}
		</span>
	{:else if leaf.href === undefined}
		<!-- A row with no address of its own acts on the page it is on: a button. -->
		<button
			type="button"
			{...mergeProps(props, {
				// A button sizes to its content where a link fills the row: it takes the row's width too.
				class: 'w-full',
				onpointerdown: (e: PointerEvent) => held(leaf, e),
				onclick: (e: MouseEvent) => acted(leaf, e),
			})}
			aria-current={currentOf(active, leaf)}
		>
			{@render label(leaf)}
		</button>
	{:else}
		<a
			href={leaf.href}
			{...mergeProps(props, {
				// Held back from the press on, while the tooltip is still open: once it starts to close it takes no props.
				onpointerdown: (e: PointerEvent) => held(leaf, e),
				onclick: (e: MouseEvent) => acted(leaf, e),
			})}
			aria-current={currentOf(active, leaf)}
		>
			{@render label(leaf)}
		</a>
	{/if}
{/snippet}

{#snippet label(leaf: PageNavLeaf)}
	{#if leaf.icon}
		<leaf.icon />
	{/if}
	<span>{leaf.title}</span>
	{#if leaf.tag}
		<span class="text-sidebar-foreground/70 ms-auto shrink-0 text-[0.625rem] uppercase"
			>{leaf.tag}</span
		>
	{/if}
{/snippet}

{#snippet actionItem(action: PageNavAction, indented: boolean)}
	<DropdownMenu.Item disabled={action.disabled} onSelect={action.onselect}>
		{#snippet child({ props })}
			<!-- Its own element, so a switch's role and state are set after the menu's props rather than under them. -->
			<div
				{...props}
				aria-label={action.label}
				role={action.pressed === undefined ? 'menuitem' : 'menuitemcheckbox'}
				aria-checked={action.pressed}
				class="{props['class'] as string} {indented ? 'ps-8' : ''}"
			>
				<span class="flex-1">{action.title}</span>
				{#if action.pressed}<Check class="size-3.5" />{/if}
			</div>
		{/snippet}
	</DropdownMenu.Item>
{/snippet}

{#snippet flyout(leaf: PageNavLeaf, children: PageNavLeaf[])}
	{@const name = leaf.childrenLabel ?? leaf.title}
	<!-- The icon rail hides a row's sub-routes (the library's `MenuSub` is not drawn there), so a button under the row
	     opens them as a menu to its side: reached by Tab like every row, its items by the arrows. -->
	<Sidebar.MenuItem>
		<DropdownMenu.Root>
			<DropdownMenu.Trigger>
				{#snippet child({ props })}
					<Sidebar.MenuButton {...props} tooltipContent={name} aria-label={name}>
						<ListTree />
						<span>{name}</span>
					</Sidebar.MenuButton>
				{/snippet}
			</DropdownMenu.Trigger>
			<DropdownMenu.Content side="right" align="start" class="w-64">
				<DropdownMenu.Label class="text-muted-foreground text-xs">{name}</DropdownMenu.Label>
				{#each children as sub, index (keyOf(sub))}
					{#if startsSection(children, index)}
						<DropdownMenu.Separator />
						<DropdownMenu.Label class="text-muted-foreground text-[0.6875rem] uppercase"
							>{sub.section}</DropdownMenu.Label
						>
					{/if}
					{#if sub.unavailable}
						<!-- Reached by the arrows like the rest and does nothing when chosen: its name the row's, its
						     description the reason, shown under the name. -->
						<DropdownMenu.Item closeOnSelect={false} onSelect={(event) => event.preventDefault()}>
							{#snippet child({ props })}
								<div
									{...props}
									aria-label={sub.title}
									aria-disabled="true"
									aria-describedby="{uid}-why-{keyOf(sub)}"
									class="data-[highlighted]:bg-accent flex w-full cursor-not-allowed flex-col items-start rounded-sm px-2 py-1.5 text-sm outline-none select-none"
								>
									<span class="text-muted-foreground">{sub.title}</span>
									<span class="text-foreground text-xs leading-snug"
										>Not available: <span id="{uid}-why-{keyOf(sub)}">{sub.unavailable}</span></span
									>
								</div>
							{/snippet}
						</DropdownMenu.Item>
					{:else}
						<DropdownMenu.Item
							onSelect={() => chose(sub)}
							aria-current={currentOf(sub.match(pathname), sub)}
						>
							{@render label(sub)}
						</DropdownMenu.Item>
						<!-- A row's own actions follow it, indented, each named with the row it acts on. -->
						{#each sub.actions ?? [] as action (action.label)}
							{@render actionItem(action, true)}
						{/each}
					{/if}
				{/each}
			</DropdownMenu.Content>
		</DropdownMenu.Root>
	</Sidebar.MenuItem>
{/snippet}

{#snippet rows(items: PageNavLeaf[], groupIndex: number)}
	{@const notes = refusals(items)}
	<Sidebar.Menu>
		{#each items as leaf (keyOf(leaf))}
			{@const describedBy = leaf.unavailable
				? noteId(groupIndex, notes.indexOf(leaf.unavailable))
				: undefined}
			{@const children = leaf.unavailable ? [] : (leaf.children ?? [])}
			<Sidebar.MenuItem>
				<Sidebar.MenuButton
					tooltipContent={leaf.unavailable ? `${leaf.title}: ${leaf.unavailable}` : leaf.title}
					tooltipContentProps={quiet?.title === leaf.title ? { class: 'hidden' } : {}}
					isActive={isActive(leaf, pathname)}
				>
					{#snippet child({ props })}
						{@render leafLink(leaf, props, describedBy, isActive(leaf, pathname))}
					{/snippet}
				</Sidebar.MenuButton>
				{#if children.length > 0}
					<!-- Sub-routes stay mounted but collapse with the parent, so the rail keeps a stable
					     height while you move around inside a section. -->
					<Collapsible.Root open={isActive(leaf, pathname)}>
						<Collapsible.Content>
							<Sidebar.MenuSub aria-label={leaf.childrenLabel ?? leaf.title}>
								{#each children as sub, index (keyOf(sub))}
									{@const subNote = sub.unavailable ? `${uid}-sub-${keyOf(sub)}` : undefined}
									{#if startsSection(children, index)}
										<li
											role="presentation"
											class="text-sidebar-foreground/70 px-2 pt-1 text-[0.6875rem] uppercase"
										>
											{sub.section}
										</li>
									{/if}
									{@const actions = sub.unavailable ? [] : (sub.actions ?? [])}
									<Sidebar.MenuSubItem>
										<Sidebar.MenuSubButton
											isActive={sub.match(pathname)}
											class={actions.length > 0 ? 'pe-7' : ''}
										>
											{#snippet child({ props })}
												{@render leafLink(sub, props, subNote, sub.match(pathname))}
											{/snippet}
										</Sidebar.MenuSubButton>
										{#if actions.length > 0}
											<!-- What may be done to the row's object without opening it: a menu of its own, so acting
											     on one row never applies it or changes what is on screen. -->
											<DropdownMenu.Root>
												<DropdownMenu.Trigger>
													{#snippet child({ props })}
														<button
															{...props}
															type="button"
															aria-label={sub.actionsLabel ?? `Actions for ${sub.title}`}
															class="text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-sidebar-ring absolute top-1 right-1 flex size-5 items-center justify-center rounded-md outline-hidden focus-visible:ring-2"
														>
															<MoreHorizontal class="size-3.5" />
														</button>
													{/snippet}
												</DropdownMenu.Trigger>
												<DropdownMenu.Content side="right" align="start" class="w-56">
													<DropdownMenu.Label class="text-muted-foreground text-xs"
														>{sub.title}</DropdownMenu.Label
													>
													{#each actions as action (action.label)}
														{@render actionItem(action, false)}
													{/each}
												</DropdownMenu.Content>
											</DropdownMenu.Root>
										{/if}
										{#if sub.unavailable}
											<!-- A sub-route's reason is its own: said under it, and its description. -->
											<p
												id={subNote}
												data-slot="sidebar-refusal"
												class="text-sidebar-foreground/70 px-2 text-[0.6875rem] leading-snug"
											>
												{sub.unavailable}
											</p>
										{/if}
									</Sidebar.MenuSubItem>
								{/each}
							</Sidebar.MenuSub>
						</Collapsible.Content>
					</Collapsible.Root>
				{/if}
			</Sidebar.MenuItem>
			{#if children.length > 0 && sidebar.state === 'collapsed' && !sidebar.isMobile}
				{@render flyout(leaf, children)}
			{/if}
		{/each}
	</Sidebar.Menu>
	{#each notes as note, index (note)}
		<!-- The icon rail has no room for it: there the row's tooltip carries the same reason. -->
		<p
			id={noteId(groupIndex, index)}
			data-slot="sidebar-refusal"
			class="text-sidebar-foreground/70 px-2 pt-1 text-[0.6875rem] uppercase group-data-[collapsible=icon]:hidden"
		>
			{note}
		</p>
	{/each}
{/snippet}

<svelte:window onpointermove={moved} />

{#if nav}
	{#each nav.groups as group, index (group.label ?? `rows-${index}`)}
		{#if group.label === undefined}
			<!-- Rows with no heading: the top of the rail, above every labelled section. -->
			<Sidebar.Group>
				<Sidebar.GroupContent>
					{@render rows(group.items, index)}
				</Sidebar.GroupContent>
			</Sidebar.Group>
		{:else}
			{@const label = group.label}
			{@const open = groupOpen(group, pathname)}
			<!-- A closed group that holds the page you are on says so on its heading. -->
			{@const marked = !open && holdsActive(group.items, pathname)}
			<Collapsible.Root
				{open}
				onOpenChange={(next) => (chosen[label] = next)}
				class="group/collapsible"
			>
				<Sidebar.Group>
					<Sidebar.GroupLabel>
						{#snippet child({ props })}
							<!-- mergeProps joins the label's classes with the mark's. -->
							<Collapsible.Trigger
								{...mergeProps(props, {
									'data-active': marked,
									class:
										'data-[active=true]:text-sidebar-accent-foreground data-[active=true]:font-semibold',
								})}
							>
								{label}
								{#if marked}
									<span class="bg-sidebar-primary ms-1.5 size-1.5 rounded-full" aria-hidden="true"
									></span>
									<span class="sr-only">, holds the current page</span>
								{/if}
								<ChevronRight
									class="ms-auto transition-transform group-data-[state=open]/collapsible:rotate-90"
								/>
							</Collapsible.Trigger>
						{/snippet}
					</Sidebar.GroupLabel>
					<Collapsible.Content>
						<Sidebar.GroupContent>
							{@render rows(group.items, index)}
						</Sidebar.GroupContent>
					</Collapsible.Content>
				</Sidebar.Group>
			</Collapsible.Root>
		{/if}
	{/each}
{/if}
