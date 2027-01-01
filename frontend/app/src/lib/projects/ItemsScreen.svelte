<script lang="ts">
	// A project's items: one screen, looked at four ways (`item-views.ts`), each with how many items it holds. What waits
	// for the reader is where an address naming no view opens, decided once, as the counts come: a colleague's work that
	// changes them later moves nobody to another view.
	import { untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { ListChecks } from '@lucide/svelte';
	import { standing } from '#lib/labels/class-tree.ts';
	import type { LiveChange } from '#lib/api/live.svelte.ts';
	import type { Project, TaskListing } from '#lib/api/projects.types.ts';
	import BrowsePanel from './BrowsePanel.svelte';
	import DataManager from './DataManager.svelte';
	import ItemViews from './ItemViews.svelte';
	import {
		ITEM_VIEWS,
		openingView,
		shownAs,
		viewAsked,
		viewsFor,
		type ItemView,
	} from './item-views.ts';
	import LabelGrid from './LabelGrid.svelte';
	import ListSkeleton from './ListSkeleton.svelte';
	import { parseView, QUEUE_VIEW_KEY, type QueueView } from './queue-view.ts';
	import ReviewPanel from './ReviewPanel.svelte';
	import { pageActions } from '#lib/shell/page-actions.svelte.ts';

	let {
		project,
		whole,
		permissions,
		me,
		counted,
		unanswered,
		droppable,
		onchanged,
	}: {
		project: Project;
		/** Whether some class labels a whole item, so the items to label open as the grid. */
		whole: boolean;
		permissions: readonly string[];
		me: string | null;
		/** The project's counts and each person's part; null until they are read. */
		counted: TaskListing | null;
		/** Whether the counts could not be read: the screen opens on every item then. */
		unanswered: boolean;
		/** Whether items may still be removed. */
		droppable: boolean;
		onchanged: () => void;
	} = $props();

	const projectId = $derived(project.project_id);
	const classes = $derived(standing(project.ontology.classes));
	const consensusN = $derived(project.consensus_n ?? 1);

	const can = $derived({
		// Closing the labeling ends the sending of items; those unfinished are still labeled and reviewed.
		labels: ['labeling', 'frozen'].includes(project.state) && permissions.includes('can_annotate'),
		reviews: permissions.includes('can_review'),
		annotates: permissions.includes('can_annotate'),
	});
	const waiting = $derived(counted?.waiting ?? null);
	const counts = $derived<Partial<Record<ItemView, number>>>(
		counted === null || waiting === null
			? {}
			: {
					label: waiting.to_label,
					review: waiting.to_review,
					// Someone who may not review looks through their own work alone (`BrowsePanel`).
					browse: can.reviews ? waiting.labeled : waiting.labeled_by_reader,
					items: counted.total,
				},
	);

	const offered = $derived(viewsFor(can));
	/** The view the address names; one this reader is not offered (an old link's, a colleague's) is none. */
	const asked = $derived.by((): ItemView | null => {
		const named = viewAsked(page.url.searchParams);
		return named !== null && offered.includes(named) ? named : null;
	});
	const opening = $derived(
		unanswered
			? 'items'
			: openingView({
					...can,
					toLabel: waiting?.to_label ?? null,
					toReview: waiting?.to_review ?? null,
				}),
	);
	$effect(() => {
		if (asked !== null || opening === null) return;
		const first = opening;
		untrack(() => go({ tab: first }, true));
	});

	/** Every item as a list or its pictures, as the reader last chose in this browser. */
	let kept = $state<QueueView>(stored());
	function stored(): QueueView {
		try {
			return parseView(localStorage.getItem(QUEUE_VIEW_KEY));
		} catch {
			return 'list';
		}
	}
	const as = $derived.by((): QueueView | null => {
		if (asked === 'label' || asked === 'review')
			return shownAs(page.url.searchParams, asked, whole);
		return asked === 'items' ? kept : null;
	});

	/** Go to another view: its address holds it alone, since a filter of one view is not another's. */
	function go(names: Record<string, string>, replaceState = false): void {
		const address = new URLSearchParams(names);
		const reader = page.url.searchParams.get('project');
		if (reader !== null) address.set('project', reader);
		// oxlint-disable-next-line svelte/no-navigation-without-resolve -- the same path, its query changed
		void goto(`?${address}`, { reset: false, replaceState });
	}
	/** How each view was last shown while this screen is open: a view come back to is shown so again. */
	const chosen: Partial<Record<ItemView, QueueView>> = {};
	function goTo(tab: ItemView): void {
		const now = page.url.searchParams.get('as');
		if (asked !== null && (now === 'list' || now === 'grid')) chosen[asked] = now;
		const as = chosen[tab];
		go(as === undefined ? { tab } : { tab, as });
	}
	// The command palette goes to the other views by the names they have here.
	$effect(() =>
		pageActions.offer(() =>
			ITEM_VIEWS.filter(({ id }) => id !== asked && offered.includes(id)).map(({ id, title }) => ({
				key: `items:${id}`,
				title: id === 'items' ? 'All items' : title,
				icon: ListChecks,
				run: () => goTo(id),
			})),
		),
	);
	function showAs(next: QueueView): void {
		if (asked === 'label' || asked === 'review') {
			go({ tab: asked, as: next });
			return;
		}
		kept = next;
		try {
			localStorage.setItem(QUEUE_VIEW_KEY, next);
		} catch {
			// Not kept; the view still changes.
		}
	}

	let shown = $state<
		| {
				reload: (members?: boolean) => void;
				tell: (changes: LiveChange[]) => void;
				catchUp: () => void;
		  }
		| undefined
	>();
	/** Read the view shown again; with `members` false, not the project's people. */
	export function reload(members = true): void {
		shown?.reload(members);
	}
	/** Show in the view open what other people did to its items (`live-list.ts`). */
	export const tell = (changes: LiveChange[]): void => shown?.tell(changes);
	/** Read the view whole, where what was told left its length or order out of date. */
	export const catchUp = (): void => shown?.catchUp();
</script>

{#if asked === null || me === null}
	<ListSkeleton said="Reading what waits for you…" />
{:else}
	<div class="flex min-w-0 flex-col gap-5">
		<ItemViews {offered} view={asked} {counts} {as} onview={goTo} onas={showAs} />
		{#if as === 'grid' && (asked === 'label' || asked === 'review')}
			<!-- Each view's grid is its own: the items selected and the steps to undo belong to what it lists. -->
			{#key asked}
				<LabelGrid
					bind:this={shown}
					{projectId}
					{permissions}
					{me}
					classes={project.ontology.classes}
					instructions={project.instructions}
					sampling={project.sampling}
					{onchanged}
				/>
			{/key}
		{:else if asked === 'browse'}
			<BrowsePanel bind:this={shown} {projectId} {permissions} {me} {classes} {consensusN} />
		{:else if asked === 'review'}
			<ReviewPanel bind:this={shown} {projectId} {me} {consensusN} />
		{:else}
			{#key asked}
				<DataManager
					bind:this={shown}
					{projectId}
					{permissions}
					{droppable}
					{classes}
					contributors={counted?.contributors ?? []}
					contributorPeople={counted?.people ?? {}}
					{me}
					{consensusN}
					adjudications={project.adjudications ?? {}}
					sampling={project.sampling}
					view={as ?? 'list'}
					openTo={asked === 'label' ? me : null}
					{onchanged}
				/>
			{/key}
		{/if}
	</div>
{/if}
