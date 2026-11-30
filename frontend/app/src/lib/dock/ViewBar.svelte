<script lang="ts">
	/**
	 * What is on screen and the dataset's saved views, above the dock: the view applied now and whether the dock has
	 * moved on from it (Save writes what is on screen into it), saving what is on screen as a new view, and what the
	 * last act on a view did. A view is the arrangement of panels, a plain table's set-ups of its Atlas, Graph and Tree,
	 * and the rows it listed (`./store.ts`'s `ViewSnapshot`). (A saved SEARCH is the Results panel's own, `saved-views`.)
	 *
	 * THE VIEWS ARE LISTED IN THE SIDEBAR, and only there (`#lib/nav.ts`): each row applies its view, and its own menu
	 * makes it the default, shares it, gives its link, stops sharing it or deletes it, without applying it. What stays
	 * here is what concerns the arrangement on screen, which no row can act on: saving into the applied view, and
	 * saving a new one. It costs one line of the dock's height where a list cost a column of its width.
	 *
	 * The modified marker beside the view's name is the visible half of the decision `DockViews` makes: loading a view
	 * does NOT redirect autosave at it. Autosave keeps writing the implicit draft, and the view stays frozen until the
	 * reader presses Save. Overwriting on every drag would mean a saved arrangement could never be opened to LOOK at it
	 * without destroying it.
	 *
	 * A view shared from the sidebar (ADR 0022) is kept by the annotator; its link, `/datasets/<id>?view=<view id>`, is
	 * shown here once it is shared or asked for.
	 */
	import { Link, Plus, Save } from '@lucide/svelte';
	import { copyViewLink, viewLink } from './view-link.ts';
	import type { DockViews } from './views.svelte.ts';

	interface Props {
		views: DockViews;
		/** The dataset the views are of, which a shared view's link names. */
		dataset: string;
	}
	let { views, dataset }: Props = $props();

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
			<span class="empty">None applied: open one from the sidebar.</span>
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
			class="text"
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
		The sidebar lists your {views.shared.length} newest shared views of this dataset; you share more.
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
		margin-inline-start: auto;
		padding: 0 6px;
		font-size: 11px;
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
