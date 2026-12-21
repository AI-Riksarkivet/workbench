<script lang="ts">
	/**
	 * What is on screen and the dataset's saved views, above the dock: the view applied now and whether the dock has
	 * moved on from it (Save writes what is on screen into it), saving what is on screen as a new view, and what the
	 * last act on a view did. A view is the arrangement of panels, a plain table's set-ups of its Atlas, Graph and Tree,
	 * and the rows it listed (`./store.ts`'s `ViewSnapshot`). (A saved SEARCH is the Results panel's own, `saved-views`.)
	 *
	 * THE VIEWS ARE LISTED HERE, in the bar's one menu ("Saved views"): each item applies its view, and the items under
	 * it make it the default, share it, give its link, stop sharing it or delete it, without applying it. Beside it
	 * are what concerns the arrangement on screen: saving into the applied view, and saving a new one. It costs one
	 * line of the dock's height where a list cost a column of its width.
	 *
	 * The modified marker beside the view's name is the visible half of the decision `DockViews` makes: loading a view
	 * does NOT redirect autosave at it. Autosave keeps writing the implicit draft, and the view stays frozen until the
	 * reader presses Save. Overwriting on every drag would mean a saved arrangement could never be opened to LOOK at it
	 * without destroying it.
	 *
	 * A view shared from the menu (ADR 0022) is kept by the annotator; its link, `/datasets/<id>?view=<view id>`, is
	 * shown here once it is shared or asked for.
	 */
	import { Bookmark, Check, Link, Plus, Save } from '@lucide/svelte';
	import * as DropdownMenu from '@ui-kit/core/dropdown-menu';
	import { copyViewLink, viewLink } from './view-link.ts';
	import type { DockViews } from './views.svelte.ts';

	interface Props {
		views: DockViews;
		/** The dataset the views are of, which a shared view's link names. */
		dataset: string;
		/** Apply a saved view, as the page applies one. */
		onapply: (id: string) => void;
		/** Stop sharing a view, once the person has said yes. */
		onstopsharing: (id: string) => void;
	}
	let { views, dataset, onapply, onstopsharing }: Props = $props();

	/** One act on a view, named with the view it acts on (`Delete Harbour`), so an item read alone says it all. */
	interface ViewAct {
		title: string;
		label: string;
		run: () => void;
		/** A switch's state (the view the dataset opens with), or absent for an act. */
		pressed?: boolean;
		disabled: boolean;
	}

	/** What may be done to a view kept here: made the default, shared or deleted. */
	function keptActs(view: { id: string; name: string; isDefault: boolean }): ViewAct[] {
		return [
			{
				title: view.isDefault ? 'Default' : 'Make default',
				// The visible words first, so a voice command saying them finds the item.
				label: `${view.isDefault ? 'Default' : 'Make default'}: ${view.name}`,
				run: () => void views.toggleDefault(view.id),
				pressed: view.isDefault,
				disabled: views.busy,
			},
			...(views.canShare
				? [
						{
							title: 'Share',
							label: `Share ${view.name}`,
							run: () => void views.share(view.id),
							disabled: views.busy,
						},
					]
				: []),
			{
				title: 'Delete',
				label: `Delete ${view.name}`,
				run: () => void views.remove(view.id),
				disabled: views.busy,
			},
		];
	}

	/** What may be done to one of the reader's shared views: give its link, or stop sharing it. */
	function sharedActs(view: { id: string; name: string }): ViewAct[] {
		return [
			{
				title: 'Copy the link',
				label: `Copy the link to ${view.name}`,
				run: () => void copyViewLink(views, dataset, view.id, view.name),
				disabled: false,
			},
			{
				title: 'Stop sharing',
				label: `Stop sharing ${view.name}`,
				run: () => onstopsharing(view.id),
				disabled: views.busy,
			},
		];
	}

	/** Every view listed, kept here first, then the reader's shared ones. */
	const listed = $derived([
		...views.views.map((v) => ({ id: v.id, name: v.name, shared: false, acts: keptActs(v) })),
		...(views.canShare
			? views.shared.map((v) => ({ id: v.id, name: v.name, shared: true, acts: sharedActs(v) }))
			: []),
	]);

	let creating = $state(false);
	let draftName = $state('');

	async function create(): Promise<void> {
		if (draftName.trim() === '') return;
		if (await views.saveAs(draftName)) {
			draftName = '';
			creating = false;
		}
	}

	/** The view applied now: one kept in this browser, or one of the reader's shared ones. */
	const kept = $derived(views.active);
	const shared = $derived(views.shared.find((v) => v.id === views.activeId) ?? null);
</script>

<div class="bar" role="group" aria-label="Saved views">
	{#if views.phase === 'unreadable'}
		<!-- Never rendered as "no saved views": that reads as empty and invites the user to recreate work that is
		     still there. -->
		<p class="problem">
			Your saved views could not be read ({views.detail}). They have not been changed.
		</p>
		<button
			type="button"
			class="text"
			disabled={views.busy}
			title="Discard the saved views that could not be read, so views can be saved again"
			onclick={() => void views.reset()}
		>
			Reset views
		</button>
	{:else}
		<span class="label">View</span>
		{#if kept !== null}
			<span class="name">{kept.name}</span>
			<!-- The whole point of the state model, in one dot. -->
			{#if views.dirty}<span class="dot" title="Modified since it was saved">●</span>{/if}
			<button
				type="button"
				class="icon"
				title="Save what is on screen into this view"
				aria-label="Save view"
				disabled={!views.dirty || views.busy}
				onclick={() => void views.save()}
			>
				<Save size={13} />
			</button>
		{:else if shared !== null}
			<span class="name">{shared.name}</span>
			<span class="tag">shared</span>
		{:else if views.views.length === 0}
			<span class="empty"
				>No saved views of this dataset yet. Arrange the dock, then press New view.</span
			>
		{:else}
			<span class="empty">None applied: open one from Saved views.</span>
		{/if}
		{#if listed.length > 0}
			<DropdownMenu.Root>
				<DropdownMenu.Trigger>
					{#snippet child({ props })}
						<button {...props} type="button" class="text menu">
							<Bookmark size={13} /> Saved views
						</button>
					{/snippet}
				</DropdownMenu.Trigger>
				<DropdownMenu.Content align="start" class="w-64">
					{#each listed as view, index (`${view.shared}:${view.id}`)}
						{#if index > 0}<DropdownMenu.Separator />{/if}
						<DropdownMenu.Item onSelect={() => onapply(view.id)}>
							{#snippet child({ props })}
								<div
									{...props}
									aria-current={views.activeId === view.id ? 'true' : undefined}
									class="{props['class'] as string} font-medium"
								>
									<span class="flex-1 truncate">{view.name}</span>
									{#if view.shared}<span class="tag">shared</span>{/if}
									{#if views.activeId === view.id}<Check
											class="size-3.5"
											aria-label="applied"
										/>{/if}
								</div>
							{/snippet}
						</DropdownMenu.Item>
						<!-- A view's own acts follow it, indented, each named with the view it acts on. -->
						{#each view.acts as act (act.label)}
							<DropdownMenu.Item disabled={act.disabled} onSelect={act.run}>
								{#snippet child({ props })}
									<!-- Its own element, so a switch's role and state are set after the menu's props. -->
									<div
										{...props}
										aria-label={act.label}
										role={act.pressed === undefined ? 'menuitem' : 'menuitemcheckbox'}
										aria-checked={act.pressed}
										class="{props['class'] as string} ps-6"
									>
										<span class="flex-1">{act.title}</span>
										{#if act.pressed}<Check class="size-3.5" />{/if}
									</div>
								{/snippet}
							</DropdownMenu.Item>
						{/each}
					{/each}
				</DropdownMenu.Content>
			</DropdownMenu.Root>
		{/if}
		{#if creating}
			<form
				class="new"
				onsubmit={(e) => {
					e.preventDefault();
					void create();
				}}
			>
				<!-- The field appears on an explicit click, so focusing it is what the click asked for. -->
				<!-- svelte-ignore a11y_autofocus -->
				<input
					bind:value={draftName}
					type="text"
					placeholder="Name this view…"
					aria-label="View name"
					autofocus
				/>
			</form>
		{/if}
		<button
			type="button"
			class={['text', { menu: listed.length === 0 }]}
			title="Save what is on screen as a new view"
			aria-expanded={creating}
			onclick={() => (creating = !creating)}
		>
			<Plus size={13} /> New view
		</button>
	{/if}
</div>

{#if views.lastError !== null}
	<p class="line problem">{views.lastError}</p>
{:else if views.notice !== null}
	<p class="line" role="status">{views.notice}</p>
{/if}
{#if views.canShare && views.sharedProblem !== null}
	<p class="line problem">{views.sharedProblem}</p>
{/if}
{#if views.canShare && views.sharedCut}
	<p class="line">
		Saved views lists your {views.shared.length} newest shared views of this dataset; you share more.
	</p>
{/if}
{#if views.linkShown}
	{@const shown = views.linkShown}
	<div class="line link">
		<label for="dock-view-link">The link to {shown.name}</label>
		<input
			id="dock-view-link"
			type="text"
			readonly
			value={viewLink(dataset, shown.id)}
			onfocus={(e) => e.currentTarget.select()}
		/>
		<button
			type="button"
			class="icon"
			title="Copy the link"
			aria-label="Copy this link"
			onclick={() => void copyViewLink(views, dataset, shown.id, shown.name)}
		>
			<Link size={13} />
		</button>
	</div>
{/if}

<style>
	.bar,
	.line {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px;
		margin: 0;
		padding: 4px 8px;
		border-bottom: 1px solid var(--border);
		background: var(--background);
		font-size: 12px;
		color: var(--muted-foreground);
	}
	.bar p {
		margin: 0;
	}
	.label {
		font-size: 11px;
		font-weight: 500;
		text-transform: uppercase;
		letter-spacing: 0.04em;
	}
	.name {
		max-width: 16rem;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		color: var(--foreground);
	}
	.dot {
		font-size: 9px;
		color: var(--warning, var(--muted-foreground));
	}
	.tag {
		padding: 0 4px;
		border-radius: calc(var(--radius) - 6px);
		background: var(--accent);
		font-size: 10px;
	}
	.empty {
		font-size: 11px;
	}
	.new {
		display: contents;
	}
	.icon,
	.text {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		height: 22px;
		border: none;
		border-radius: calc(var(--radius) - 6px);
		background: transparent;
		color: var(--muted-foreground);
		cursor: pointer;
	}
	.icon {
		justify-content: center;
		width: 22px;
	}
	.text {
		padding: 0 6px;
		font-size: 11px;
	}
	/* The menu of the views stands apart from the applied view's name; New view follows it. */
	.menu {
		margin-inline-start: auto;
	}
	.icon:hover:not(:disabled),
	.text:hover:not(:disabled) {
		color: var(--foreground);
		background: var(--accent);
	}
	.icon:disabled,
	.text:disabled {
		opacity: 0.35;
		cursor: default;
	}
	.icon:focus-visible,
	.text:focus-visible,
	input:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: -2px;
	}
	input {
		min-width: 10rem;
		padding: 2px 6px;
		border: 1px solid var(--border);
		border-radius: calc(var(--radius) - 6px);
		background: var(--background);
		color: var(--foreground);
		font-size: 12px;
	}
	.link input {
		flex: 1 1 16rem;
	}
	.problem {
		color: var(--destructive);
	}
</style>
