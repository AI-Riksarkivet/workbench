<script lang="ts">
	/**
	 * A dataset's saved views, in the header beside its name (`#lib/shell/header-part.svelte.ts`): the design system's
	 * dropdown menu, whose trigger names the view applied now (or says none is, or that the arrangement has unsaved
	 * changes against it), and whose menu lists the views as a choice of one (each a `menuitemradio`, the applied one
	 * checked), each row with a "more" submenu of what may be done to that view without applying it; then New view, and
	 * under the applied view's name Save changes and its own acts. A view is the arrangement of panels, a plain table's
	 * set-ups of its Atlas, Graph and Tree, and the rows it listed (`./store.ts`'s `ViewSnapshot`), and the queries saved in
	 * it, which the Query panel lists. (A saved SEARCH is the Results panel's own, `saved-views`.)
	 *
	 * A menu and not the combobox: a combobox's popup is a list of options, which cannot carry the acts on a view (an
	 * option holds no control), and its list takes Enter, so the naming form could not live in it either. The naming
	 * form and a shared view's link are one popover anchored to the trigger; Delete and Stop sharing ask first in the
	 * design system's alert dialog. What an act did is said beside the trigger; what kept one from happening is the
	 * page's to say (`views.lastError`).
	 *
	 * The unsaved-changes mark is the visible half of the decision `DockViews` makes: loading a view does NOT redirect
	 * autosave at it. Autosave keeps writing the implicit draft, and the view stays as saved until Save changes.
	 *
	 * The design system's dropdown menu has no submenu parts; the "more" submenu is Bits UI's own, the primitive that
	 * menu wraps, its content given the menu content's surface.
	 */
	import { Bookmark, Check, ChevronDown, ChevronRight } from '@lucide/svelte';
	import { DropdownMenu as BitsMenu } from 'bits-ui';
	import * as AlertDialog from '@ui-kit/core/alert-dialog';
	import { Button, buttonVariants } from '@ui-kit/core/button';
	import * as DropdownMenu from '@ui-kit/core/dropdown-menu';
	import { Input } from '@ui-kit/core/input';
	import * as Popover from '@ui-kit/core/popover';
	import { pickerState } from './view-picker.ts';
	import { viewLink } from './view-link.ts';
	import type { DockViews } from './views.svelte.ts';
	import { LONGEST } from '#lib/field-limits.ts';

	interface Props {
		views: DockViews;
		/** The dataset the views are of, which a shared view's link names. */
		dataset: string;
		/** Apply a saved view, as the page applies one. */
		onapply: (id: string) => void;
	}
	let { views, dataset, onapply }: Props = $props();

	/** A view as the menu lists it: one kept in this browser, or one of the person's shared ones. */
	interface Listed {
		id: string;
		name: string;
		shared: boolean;
		isDefault: boolean;
	}

	/** One act on a view, its visible words first in its name (`Delete Harbour`), so an item read alone says it all and
	 *  a voice command saying the words finds it. */
	interface ViewAct {
		title: string;
		label: string;
		run: () => void;
		/** A switch's state (the view the dataset opens with), or absent for an act. */
		pressed?: boolean;
		destructive?: boolean;
		/** It opens the popover or the dialog, so it waits for the menu to close and give the focus back. */
		opens?: boolean;
	}

	const kept = $derived(views.active);
	const shared = $derived(views.shared.find((v) => v.id === views.activeId) ?? null);
	const unreadable = $derived(views.phase === 'unreadable');
	const summary = $derived(
		pickerState({
			unreadable,
			kept: kept && { name: kept.name, dirty: views.dirty },
			shared: shared?.name ?? null,
			linked: views.linked,
		}),
	);
	/** The view whose acts follow its name under the list: the one applied now. */
	const applied = $derived.by((): Listed | null => {
		if (kept !== null)
			return { id: kept.id, name: kept.name, shared: false, isDefault: kept.isDefault };
		if (shared !== null)
			return { id: shared.id, name: shared.name, shared: true, isDefault: false };
		return null;
	});

	/** What may be done to `view` without applying it: Delete or Stop sharing last. */
	function actsOn(view: Listed): ViewAct[] {
		if (view.shared) {
			return [
				{
					title: 'Copy link',
					label: `Copy link to ${view.name}`,
					run: () => void copyLink(view.id, view.name),
					opens: true,
				},
				{
					title: 'Stop sharing',
					label: `Stop sharing ${view.name}`,
					run: () => ask({ kind: 'stop', id: view.id, name: view.name }),
					destructive: true,
					opens: true,
				},
			];
		}
		return [
			...(views.canShare
				? [
						{
							title: 'Share a link',
							label: `Share a link to ${view.name}`,
							run: () => void share(view.id),
							opens: true,
						},
					]
				: []),
			{
				title: view.isDefault ? 'Default' : 'Make default',
				label: `${view.isDefault ? 'Default' : 'Make default'}: ${view.name}`,
				run: () => void views.toggleDefault(view.id),
				pressed: view.isDefault,
			},
			{
				title: 'Delete',
				label: `Delete ${view.name}`,
				run: () =>
					ask({
						kind: 'delete',
						id: view.id,
						name: view.name,
						losing: views.queries.find((held) => held.id === view.id)?.queries.length ?? 0,
					}),
				destructive: true,
				opens: true,
			},
		];
	}

	const keptListed = $derived(
		views.views.map((v): Listed => ({
			id: v.id,
			name: v.name,
			shared: false,
			isDefault: v.isDefault,
		})),
	);
	const sharedListed = $derived(
		views.canShare
			? views.shared.map((v): Listed => ({
					id: v.id,
					name: v.name,
					shared: true,
					isDefault: false,
				}))
			: [],
	);

	let trigger = $state<HTMLButtonElement | null>(null);
	/** What the popover anchored to the trigger holds: the naming form, or a shared view's link. */
	type LinkPane = {
		kind: 'link';
		id: string;
		name: string;
		heading: string;
		copied: 'copied' | 'refused' | null;
	};
	let pane = $state<{ kind: 'name' } | LinkPane | null>(null);
	let draftName = $state('');
	let linkField = $state<HTMLInputElement | null>(null);
	/** The destructive act the dialog asks about, kept while it closes so its words stay as it fades. */
	type Asked = { kind: 'delete' | 'stop'; id: string; name: string; losing?: number };
	let asking = $state<Asked | null>(null);
	let askOpen = $state(false);
	let cancel = $state<HTMLButtonElement | null>(null);
	/** What the last act did, said beside the trigger. */
	let said = $state<string | null>(null);
	/** An act chosen in the menu, done once the menu has closed and given the focus back, so a popover or a dialog it
	 *  opens takes the focus after it. */
	let chosen: (() => void) | null = null;

	function choose(act: () => void): void {
		chosen = act;
	}

	function settle(open: boolean): void {
		if (open) {
			said = null;
			return;
		}
		const act = chosen;
		chosen = null;
		act?.();
	}

	function openNaming(): void {
		// A view opened from its link is made one's own with one Enter.
		draftName = summary.tag === 'from a link' && summary.shown !== null ? summary.shown : '';
		pane = { kind: 'name' };
	}

	async function create(): Promise<void> {
		if (draftName.trim() === '') return;
		if (await views.saveAs(draftName)) {
			draftName = '';
			pane = null;
		}
	}

	async function share(id: string): Promise<void> {
		if (!(await views.share(id))) return;
		const made = views.linkShown;
		if (made !== null)
			pane = {
				kind: 'link',
				id: made.id,
				name: made.name,
				heading: `Shared: ${made.name}`,
				copied: null,
			};
	}

	async function copyLink(id: string, name: string): Promise<void> {
		const shown: LinkPane = { kind: 'link', id, name, heading: `Link to ${name}`, copied: null };
		pane = shown;
		await copy(shown);
	}

	/** Copy the link the popover shows, and say there whether it was; refused, the field is selected to copy by hand. */
	async function copy(shown: LinkPane): Promise<void> {
		try {
			await navigator.clipboard.writeText(viewLink(dataset, shown.id));
			pane = { ...shown, copied: 'copied' };
		} catch {
			pane = { ...shown, copied: 'refused' };
			linkField?.focus();
			linkField?.select();
		}
	}

	function ask(act: Asked): void {
		asking = act;
		askOpen = true;
	}

	async function confirmAsked(): Promise<void> {
		const act = asking;
		askOpen = false;
		if (act === null) return;
		if (act.kind === 'delete') {
			if (await views.remove(act.id)) said = `Deleted: ${act.name}.`;
		} else if (await views.stopSharing(act.id)) {
			said = `Stopped sharing: ${act.name}.`;
		}
	}

	async function saveChanges(): Promise<void> {
		const name = kept?.name;
		if (name !== undefined && (await views.save())) said = `Saved changes to ${name}.`;
	}

	/** Give the focus back to the trigger as a popover or the dialog closes. */
	function backToTrigger(event: Event): void {
		event.preventDefault();
		trigger?.focus();
	}
</script>

{#snippet act(item: ViewAct)}
	<DropdownMenu.Item
		disabled={views.busy}
		variant={item.destructive ? 'destructive' : 'default'}
		onSelect={() => (item.opens ? choose(item.run) : item.run())}
	>
		{#snippet child({ props })}
			<!-- Its own element, so a switch's role and state are set after the menu's props. -->
			<div
				{...props}
				aria-label={item.label}
				role={item.pressed === undefined ? 'menuitem' : 'menuitemcheckbox'}
				aria-checked={item.pressed}
			>
				<span class="flex-1">{item.title}</span>
				{#if item.pressed}<Check class="size-3.5" aria-hidden="true" />{/if}
			</div>
		{/snippet}
	</DropdownMenu.Item>
{/snippet}

{#snippet row(view: Listed)}
	<div class="flex items-center">
		<DropdownMenu.RadioItem
			class="min-w-0 flex-1"
			value={view.id}
			onSelect={() => onapply(view.id)}
		>
			<span class="flex-1 truncate" title={view.name}>{view.name}</span>
			{#if view.shared}
				<span class="text-muted-foreground shrink-0 text-xs">shared</span>
			{:else if view.isDefault}
				<span class="text-muted-foreground shrink-0 text-xs">default</span>
			{/if}
		</DropdownMenu.RadioItem>
		<!-- What may be done to this view without applying it, one level down: the arrows reach it after the row, and
		     the right arrow opens it. -->
		<BitsMenu.Sub>
			<BitsMenu.SubTrigger
				aria-label="More for {view.name}"
				title="More for {view.name}"
				class="text-muted-foreground data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground data-[state=open]:bg-accent flex size-8 shrink-0 cursor-default items-center justify-center rounded-sm outline-none select-none"
			>
				<ChevronRight class="size-3.5" aria-hidden="true" />
			</BitsMenu.SubTrigger>
			<BitsMenu.Portal>
				<BitsMenu.SubContent
					aria-label="More for {view.name}"
					sideOffset={4}
					class="bg-popover text-popover-foreground shadow-float data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 z-50 min-w-44 rounded-lg p-1"
				>
					{#each actsOn(view) as item (item.label)}
						{#if item.destructive}<DropdownMenu.Separator />{/if}
						{@render act(item)}
					{/each}
				</BitsMenu.SubContent>
			</BitsMenu.Portal>
		</BitsMenu.Sub>
	</div>
{/snippet}

<DropdownMenu.Root onOpenChangeComplete={settle}>
	<DropdownMenu.Trigger bind:ref={trigger}>
		{#snippet child({ props })}
			<!-- The ring is drawn inside it, since the header's row clips what overflows it; it shrinks with the row, so a
			     long view name truncates. -->
			<Button
				{...props}
				variant="ghost"
				size="sm"
				aria-label={summary.label}
				title={summary.unsaved && summary.shown !== null
					? `${summary.shown} has unsaved changes`
					: (summary.shown ?? undefined)}
				class="min-w-0 shrink px-2 focus-visible:ring-inset focus-visible:ring-offset-0"
			>
				<Bookmark class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
				{#if unreadable}
					<span class="text-destructive-ink truncate">Views could not be read</span>
				{:else if summary.shown === null}
					<span class="text-muted-foreground truncate">Views</span>
				{:else}
					<span class="text-foreground max-w-64 truncate">{summary.shown}</span>
					{#if summary.unsaved}
						<span class="text-warning shrink-0 text-[0.625rem]" aria-hidden="true">●</span>
						<!-- The words, where there is room; the dot stays when the header is tight. -->
						<span class="text-muted-foreground hidden shrink-0 text-xs xl:inline">· unsaved</span>
					{/if}
					{#if summary.tag !== null}
						<span class="bg-accent text-muted-foreground shrink-0 rounded-xs px-1 text-xs"
							>{summary.tag}</span
						>
					{/if}
				{/if}
				<ChevronDown class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
			</Button>
		{/snippet}
	</DropdownMenu.Trigger>
	<DropdownMenu.Content align="start" class="w-80">
		{#if unreadable}
			<p class="text-destructive-ink px-2 py-1.5 text-xs">
				Your saved views could not be read ({views.detail}). They have not been changed.
			</p>
		{:else}
			{#if keptListed.length === 0 && sharedListed.length === 0}
				<p class="text-muted-foreground px-2 py-1.5 text-xs">
					No saved views yet. Arrange the panels, then choose New view.
				</p>
			{/if}
			<DropdownMenu.RadioGroup value={views.activeId ?? ''}>
				{#if keptListed.length > 0}
					<DropdownMenu.Label>Saved views</DropdownMenu.Label>
					{#each keptListed as view (view.id)}{@render row(view)}{/each}
				{/if}
				{#if sharedListed.length > 0}
					<DropdownMenu.Label>Shared by you</DropdownMenu.Label>
					{#each sharedListed as view (view.id)}{@render row(view)}{/each}
					{#if views.sharedCut}
						<p class="text-muted-foreground px-2 py-1 text-xs">
							Your {sharedListed.length} newest shared views are listed; you share more.
						</p>
					{/if}
				{/if}
			</DropdownMenu.RadioGroup>
		{/if}
		<DropdownMenu.Separator />
		<DropdownMenu.Item disabled={unreadable} onSelect={() => choose(openNaming)}
			>New view…</DropdownMenu.Item
		>
		{#if applied !== null}
			<DropdownMenu.Label class="truncate normal-case" title={applied.name}
				>{applied.name}</DropdownMenu.Label
			>
		{/if}
		{#if summary.refusal === null}
			<DropdownMenu.Item disabled={views.busy} onSelect={() => void saveChanges()}>
				<span class="min-w-0 flex-1 truncate" title="Save changes to {kept?.name ?? ''}"
					>Save changes to {kept?.name ?? ''}</span
				>
			</DropdownMenu.Item>
		{:else}
			<!-- Reached by the arrows like the rest and doing nothing when chosen, so its reason is read too: its name is
			     the act, its description the reason (as the dock's menu lists a panel it cannot open). -->
			<DropdownMenu.Item closeOnSelect={false} onSelect={(event) => event.preventDefault()}>
				{#snippet child({ props })}
					<div
						{...props}
						aria-label="Save changes"
						aria-disabled="true"
						aria-describedby="why-save-changes"
						class="data-[highlighted]:bg-accent flex w-full cursor-not-allowed flex-col items-start px-2 py-1.5 text-sm outline-none select-none"
					>
						<span class="text-muted-foreground">Save changes</span>
						<span id="why-save-changes" class="text-foreground text-xs leading-snug"
							>{summary.refusal}</span
						>
					</div>
				{/snippet}
			</DropdownMenu.Item>
		{/if}
		{#if applied !== null}
			{#each actsOn(applied) as item (item.label)}
				{#if item.destructive}<DropdownMenu.Separator />{/if}
				{@render act(item)}
			{/each}
		{/if}
	</DropdownMenu.Content>
</DropdownMenu.Root>
<span role="status" class="text-muted-foreground ms-2 min-w-0 truncate text-xs">{said ?? ''}</span>

<Popover.Root
	bind:open={() => pane !== null, (open) => (pane = open ? pane : null)}
	onOpenChange={(open) => open || (draftName = '')}
>
	<Popover.Content
		customAnchor={trigger}
		align="start"
		class="w-96 p-3"
		onCloseAutoFocus={backToTrigger}
	>
		{#if pane?.kind === 'name'}
			<form
				class="flex flex-col gap-2"
				aria-label="New view"
				onsubmit={(event) => {
					event.preventDefault();
					void create();
				}}
			>
				<p class="text-muted-foreground text-xs">Save what is on screen as a new view.</p>
				<label for="new-view-name" class="text-xs">View name</label>
				<Input
					id="new-view-name"
					bind:value={draftName}
					type="text"
					placeholder="Name this view…"
					maxlength={LONGEST.viewName}
				/>
				<div class="flex justify-end gap-2">
					<Button variant="ghost" size="xs" onclick={() => (pane = null)}>Cancel</Button>
					<Button type="submit" size="xs" disabled={draftName.trim() === '' || views.busy}
						>Save view</Button
					>
				</div>
			</form>
		{:else if pane?.kind === 'link'}
			{@const shown = pane}
			<div class="flex flex-col gap-2" role="group" aria-label={shown.heading}>
				<p class="text-sm">{shown.heading}</p>
				<label for="view-link" class="text-muted-foreground text-xs">The link to {shown.name}</label
				>
				<Input
					id="view-link"
					bind:ref={linkField}
					type="text"
					readonly
					value={viewLink(dataset, shown.id)}
					onfocus={(event) => event.currentTarget.select()}
				/>
				<div class="flex items-center justify-between gap-2">
					<span role="status" class="text-xs">
						{#if shown.copied === 'copied'}
							Link copied.
						{:else if shown.copied === 'refused'}
							The link could not be copied here: it is selected, copy it by hand.
						{/if}
					</span>
					<Button size="xs" onclick={() => void copy(shown)}>Copy link</Button>
				</div>
			</div>
		{/if}
	</Popover.Content>
</Popover.Root>

<AlertDialog.Root bind:open={askOpen}>
	<AlertDialog.Content
		onOpenAutoFocus={(event) => {
			// The careful answer is the one the focus starts on.
			event.preventDefault();
			cancel?.focus();
		}}
		onCloseAutoFocus={backToTrigger}
	>
		{#if asking !== null}
			<AlertDialog.Title
				>{asking.kind === 'delete' ? 'Delete' : 'Stop sharing'} {asking.name}?</AlertDialog.Title
			>
			<AlertDialog.Description>
				{#if asking.kind === 'stop'}
					Its link will stop working.
				{:else}
					{#if asking.losing}
						{asking.losing === 1
							? 'The query saved in it goes too.'
							: `The ${asking.losing} queries saved in it go too.`}
					{/if}
					This cannot be undone.
				{/if}
			</AlertDialog.Description>
			<div class="flex justify-end gap-2">
				<AlertDialog.Cancel bind:ref={cancel}>Cancel</AlertDialog.Cancel>
				<AlertDialog.Action
					class={buttonVariants({ variant: 'destructive' })}
					onclick={() => void confirmAsked()}
					>{asking.kind === 'delete' ? 'Delete' : 'Stop sharing'}</AlertDialog.Action
				>
			</div>
		{/if}
	</AlertDialog.Content>
</AlertDialog.Root>
